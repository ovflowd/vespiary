import { which } from '#cli/system.mjs';
import {
  installRelease,
  releaseDownload,
} from '#providers/tool-installers.mjs';

const tool = process.argv[2];
if (tool === 'gh' || tool === 'glab') {
  const download = await releaseDownload(tool, {
    platform: process.platform,
    arch: process.arch,
    env: process.env,
    which,
  });
  const result = await installRelease(download);
  process.exitCode = result.ok ? 0 : 1;
}
