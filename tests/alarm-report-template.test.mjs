import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import JSZip from 'jszip';
import ExcelJS from 'exceljs';
import { ALARM_FIELDS, generateAlarmWorkbookFiles } from '../graphic-analysis/file-adapter/alarm-report.mjs';

function templateTests() {
  const args = { fileId: 'file_' + 'a'.repeat(32), date: '2020-02-02', shift: '夜班' };
  const source = { fileId: args.fileId, filename: 'example.xlsx', version: 1, sha256: 'b'.repeat(64) };
  const event = (station, line, issue, seconds) => ({
    LineType: '示例类型', Line: line, Station: station, Instance: 'example-channel',
    Event: 'example', 'DT Types': 'A', Classifications: 'B', 'Alarm Code': '0001',
    'Issue Description': issue, 'Start time': '2020-02-02T23:59:00Z', 'End time': '2020-02-03T00:01:00Z',
    'DT（s）': seconds, '工作日': args.date, '班次': args.shift,
  });
  const fileParts = ['[Content_Types].xml', '_rels/.rels', 'xl/workbook.xml', 'xl/_rels/workbook.xml.rels',
    'xl/styles.xml', 'xl/theme/theme1.xml', 'xl/worksheets/sheet1.xml'].sort();
  const sourceTemplate = kind => readFile(new URL('../graphic-analysis/file-adapter/templates/eds-' + kind + '-v1.xlsx', import.meta.url));
  const workbook = async bytes => {
    const book = new ExcelJS.Workbook();
    await book.xlsx.load(bytes);
    return book.worksheets[0];
  };
  test('public workbook templates contain only static schema labels and reviewed style parts', async () => {
    for (const kind of ['summary', 'details']) {
      const bytes = await sourceTemplate(kind);
      const zip = await JSZip.loadAsync(bytes);
      assert.deepEqual(Object.keys(zip.files).sort(), fileParts);
      const xml = await zip.file('xl/worksheets/sheet1.xml').async('string');
      assert.doesNotMatch(xml, /<v>|<f[ >]|<drawing|<hyperlinks|<headerFooter/);
      const labels = [...xml.matchAll(/<t>([^<]*)<\/t>/g)].map(match => match[1]);
      assert.deepEqual(labels.sort(), (kind === 'details' ? [...ALARM_FIELDS] :
        ['线体', '异常', '线体', '通道', '报警统计', '报警统计', '合计', '合计']).sort());
    }
  });
  for (const [name, rows] of [
    ['one line', [event('Example A', 'A', '=literal alarm', 135)]],
    ['multiple stations, lines and shifts', [
      event('Example A', 'A', '=literal alarm', 30), event('Example A', 'A', '=literal alarm', 60),
      event('Example A', 'B', '额外报警', 90), event('Example B', 'C', '额外报警', 120),
      { ...event('Filtered', 'Unused', 'excluded', 999), '班次': '白班' },
    ]],
  ]) {
    test(name + ' reconciles every exported subtotal, detail row and style', async () => {
      const result = await generateAlarmWorkbookFiles({
        args, source, parsed: { columns: ALARM_FIELDS.map(name => ({ name })), rows, warnings: [] },
      });
      const selected = rows.filter(row => row['班次'] === args.shift);
      const seconds = selected.reduce((sum, row) => sum + row['DT（s）'], 0);
      const coverage = result.metadata.templateCoverage;
      assert.equal(coverage.matchedRows, selected.length);
      assert.equal(coverage.unmatchedRows, 0);
      assert.deepEqual(coverage.groups.map(group => group.name), [...new Set(selected.map(row => row.Station))].sort());
      assert.deepEqual(result.metadata.counts, { rowCount: selected.length, totalSeconds: seconds, totalMinutes: seconds / 60 });
      const summary = await workbook(result.summary);
      const totals = [];
      summary.getRow(7).eachCell((cell, colNumber) => {
        if (cell.value === '合计' && cell.master.address === cell.address) totals.push(colNumber);
      });
      assert.ok(totals.length);
      const total = row => totals.reduce((n, index) => n + (summary.getRow(row).getCell(index).value ?? 0), 0);
      for (const group of coverage.groups) {
        const matching = selected.filter(row => row.Station === group.name);
        assert.equal(total(group.subtotalRow), matching.length);
        assert.equal(total(group.subtotalRow + 1), matching.reduce((s, row) => s + row['DT（s）'], 0) / 60);
      }
      const details = await workbook(result.details);
      assert.deepEqual(details.getRow(1).values.slice(1), ALARM_FIELDS);
      assert.equal(details.actualRowCount, selected.length + 1);
      let detailSeconds = 0;
      for (let index = 2; index <= details.actualRowCount; index++) {
        assert.equal(details.getCell('H' + index).value, '0001');
        assert.equal(details.getCell('I' + index).formula, undefined);
        assert.ok(selected.some(row => row['Issue Description'] === details.getCell('I' + index).value));
        detailSeconds += details.getCell('L' + index).value;
      }
      assert.equal(detailSeconds, seconds);
      for (const kind of ['summary', 'details']) {
        const original = await JSZip.loadAsync(await sourceTemplate(kind));
        const exported = await JSZip.loadAsync(result[kind]);
        for (const path of ['xl/styles.xml', 'xl/theme/theme1.xml']) {
          assert.deepEqual(await exported.file(path).async('nodebuffer'), await original.file(path).async('nodebuffer'));
        }
      }
    });
  }
}
templateTests();
