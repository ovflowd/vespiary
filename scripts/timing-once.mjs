// Only for one measurement on the test branch: the seconds of each test file, one line each.
export default async function* (source) {
  for await (const { type, data } of source) {
    if (type === 'test:summary' && data.file) {
      yield `TIMING ${Math.round(data.duration_ms)} ${data.file.replace(process.cwd() + '/', '')}\n`;
    }
  }
}
