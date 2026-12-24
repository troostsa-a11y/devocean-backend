import { it, expect, afterEach, vi } from 'vitest';
import { startBookingAttribution, bookingAttribution } from './bookingAttribution';

afterEach(() => {
  window.dataLayer = [];
  delete window.gtag;
  sessionStorage.clear();
  vi.useRealTimers();
  for (const key of ['cookieyes-consent','_ga','_ga_6VSN8FE1ET']) document.cookie = `${key}=;Max-Age=0;path=/`;
});
it('carries consented clicks across navigation and drops them on withdrawal', async () => {
  document.cookie = 'cookieyes-consent=analytics:yes,advertisement:yes;path=/';
  history.replaceState(null,'','/?gclid=sample-1&wbraid=a_b&gbraid=bad%20id');
  startBookingAttribution();
  history.replaceState(null,'','/book-direct');
  window.gtag = (_, stream, key, done) => done(key === 'client_id' ? '11.22' : 1798100000);
  expect(await bookingAttribution()).toEqual({analytics:true, ads:true, personalization:true, clientId:'11.22',sessionId:1798100000,gclid:'sample-1',wbraid:'a_b'});
  window.dataLayer = [['consent','update',{ad_user_data:'denied'}]];
  expect(await bookingAttribution()).not.toHaveProperty('gclid');
  expect(sessionStorage.length).toBe(0);
  document.cookie = 'cookieyes-consent=analytics:no,advertisement:no;path=/';
  expect(await bookingAttribution()).toEqual({analytics:false});
});
it.each(['GS2.1.s1798100000$o2$g1','GS1.1.1798100000.2'])('bounds a blocked callback and uses the stream cookie %s',async session => {
  vi.useFakeTimers();
  window.gtag = () => {};
  document.cookie = '_ga=GA1.1.11.22;path=/';
  document.cookie = `_ga_6VSN8FE1ET=${session};path=/`;
  expect(await bookingAttribution()).toEqual({analytics:false});
  document.cookie = 'cookieyes-consent=analytics:yes,advertisement:no;path=/';
  const result = bookingAttribution();
  await vi.advanceTimersByTimeAsync(251);
  expect(await result).toMatchObject({clientId:'11.22', sessionId:'1798100000',ads:false});
});
