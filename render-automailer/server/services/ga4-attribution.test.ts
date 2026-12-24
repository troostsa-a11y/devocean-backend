import { test } from 'node:test';
import assert from 'node:assert/strict';
import { checkoutAttribution, purchasePayload, purchaseQueueFields, deliveryFields, submitPurchase } from './ga4-attribution';
import type { DirectBooking } from '../../shared/schema';

const sessionId = Math.floor(Date.now()/1000) - 60;
const input = { analytics:true, clientId:'12.345', sessionId, gclid:'abc-123', gbraid:'bad id' };
const capture = checkoutAttribution(input);
const row = { ...capture, ...purchaseQueueFields(capture), paymentStatus:'paid', status:'confirmed',sessionRef:'ref',
  totalAmount:'290.00',depositAmount:'87',currency:'USD',guestEmail:'not-for-analytics',legs:[
    { beds24BookingId:'1',roomName:'Tent',total:100,discount:10 },{ beds24BookingId:'2',roomName:'Chalet',total:200 },
  ] } as DirectBooking;

test('denied, fabricated, missing and stale identities cannot enter the queue', () => {
  for (const data of [null, {...input,analytics:false,ads:true}, {...input,clientId:'fb.123'}, {...input,sessionId:sessionId-86400}]) {
    const stored = checkoutAttribution(data);
    assert.equal(purchaseQueueFields(stored).ga4NextAttempt,null);
    assert.equal(stored.gaAttribution.gclid,undefined);
  }
  const ads = checkoutAttribution({...input,ads:true}).gaAttribution;
  assert.equal(ads.gclid,'abc-123');
  assert.equal(ads.gbraid,undefined);
});
test('one discounted multi-room purchase uses actual confirmation time, original session and browser transaction ID', () => {
  const body = purchasePayload(row);
  assert.equal(body.timestamp_micros,row.ga4ConfirmedAt.getTime()*1000);
  assert.equal(body.consent.ad_user_data,'DENIED');
  assert.equal(JSON.stringify(body).includes('not-for-analytics'),false);
  const params = body.events[0].params;
  assert.equal(params.session_id,sessionId);
  assert.equal(params.transaction_id,'direct_ref');
  assert.deepEqual(params.items.map(x=>x.price),[90,200]);
  assert.equal(params.value,290);
  assert.equal(purchasePayload({...row, paymentStatus:'refunded'}),null);
  assert.equal(purchasePayload({...row, ga4ConversionFiredAt:new Date()}),null);
  assert.equal(purchasePayload(row, Date.now()+86400000),null);
});
test('only HTTP acceptance stamps the order; bounded retry on transient failures',async t=>{
  const old = {...process.env};
  t.after(()=>{ process.env=old; });
  process.env.GA4_MEASUREMENT_ID='G-FIXTURE';process.env.GA4_API_SECRET='fixture';
  for (const status of [204,400,429,503,0]) {
    const result = await submitPurchase(row,async()=>{if(!status) throw Error();return new Response(null,{status});});
    const patch = deliveryFields(result,1);
    assert.equal(!!patch.ga4ConversionFiredAt,status===204);
    assert.equal(!!patch.ga4NextAttempt,[429,503,0].includes(status));
    assert.equal(deliveryFields(result,5).ga4NextAttempt,null);
  }
});
