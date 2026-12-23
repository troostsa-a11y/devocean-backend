import { test } from 'node:test';
import assert from 'node:assert/strict';
import { AdminReportingService } from './admin-reporting';
import { csvField, csvRow } from '../utils/csv';

test('CSV fields neutralize formulas, line breaks and quotes', () => {
  for (const trigger of ['=', '+', '-', '@', '＝']) {
    assert.equal(csvField(`${trigger}1@example.com`), `"\t${trigger}1@example.com"`);
    for (const hidden of ['\t', '\r', '\n', ' ', '\u0000']) {
      assert.equal(csvField(`${hidden}${trigger}1`), `"\t${trigger}1"`);
    }
  }
  assert.equal(csvField('"=1+1'), '"\t""=1+1"');
  assert.equal(csvField('a\r\n=b'), '"a =b"');
  assert.equal(csvRow(['ana@example.com', 'Ana "A", B', null]), '"ana@example.com","Ana ""A"", B",""');
});

test('daily and weekly reports escape every booking and error field', () => {
  const markup = `<img src="https://evil.test/x">&'`;
  const escaped = '&lt;img src=&quot;https://evil.test/x&quot;&gt;&amp;&#39;';
  const service: any = Object.create(AdminReportingService.prototype);
  const data = {
    startDate: new Date(), endDate: new Date(), emailsByType: {}, emailsSent: 0, emailsFailed: 0,
    recentBookings: [{ groupRef: markup, guestName: markup, checkInDate: markup, status: markup }],
    recentErrors: [markup],
  };
  for (const [html, count] of [[service.generateDailyReportHtml(data), 5], [service.generateWeeklyReportHtml(data), 1]]) {
    assert.ok(!html.includes('<img'));
    assert.equal(html.split(escaped).length - 1, count);
  }
});
