/** @typedef {{path:string,file?:File,reason?:string,skipped?:boolean}} Candidate */
/** @typedef {{maxFiles:number,maxBytes:number,maxDepth:number,accept:(file:File)=>boolean}} Limits */

/** Snapshot browser handles before the drop event loses access.
 * @param {DataTransfer} transfer - Dropped data
 * @returns {(File | FileSystemEntry)[]} Dropped file-system entries or files that the browser exposes.
 */
export const droppedFiles = transfer => {
  const items = Array.from(transfer.items ?? []).filter(
    item => item.kind === 'file'
  );
  return items.length
    ? items
        .map(item => item.webkitGetAsEntry?.() ?? item.getAsFile())
        .filter(item => item !== null)
    : Array.from(transfer.files);
};

/** @param {FileSystemFileEntry} entry - File handle
 * @returns {Promise<File>} Browser file
 */
const readEntry = entry =>
  new Promise((resolve, reject) => entry.file(resolve, reject));

/** @param {FileSystemDirectoryReader} reader - Directory cursor
 * @returns {Promise<FileSystemEntry[]>} Next batch
 */
const readBatch = reader =>
  new Promise((resolve, reject) => reader.readEntries(resolve, reject));

/** Read every batch, including directories with more than 100 children.
 * @param {(FileSystemEntry|File)[]} roots - Picker files or captured handles
 * @param {number} maxDepth - Maximum folder levels
 * @returns {Promise<Candidate[]>} Readable files and skipped paths
 */
export const walkFiles = async (roots, maxDepth) => {
  /** @type {Candidate[]} */
  const rows = [];
  let remaining = 5000;
  /** @param {FileSystemEntry|File} entry - Current item
   * @param {string} prefix - Parent path
   */
  const visit = async (entry, prefix) => {
    remaining--;
    const path =
      ('webkitRelativePath' in entry && entry.webkitRelativePath) ||
      prefix + entry.name;
    const directory = 'isDirectory' in entry && entry.isDirectory;
    if (path.split('/').length - Number(!directory) > maxDepth) {
      rows.push({ path, reason: 'Folder depth limit exceeded' });
      return;
    }
    try {
      if (directory) {
        if (remaining) {
          await scan(/** @type {FileSystemDirectoryEntry} */ (entry), path);
        }
      } else if ('isFile' in entry) {
        const file = await readEntry(
          /** @type {FileSystemFileEntry} */ (entry)
        );
        rows.push({ path, file });
      } else {
        rows.push({ path, file: entry });
      }
    } catch {
      rows.push({ path, reason: 'Cannot read entry' });
    }
  };
  /** @param {FileSystemDirectoryEntry} directory - Folder handle
   * @param {string} path - Relative directory name
   */
  const scan = async (directory, path) => {
    const reader = directory.createReader();
    for (;;) {
      const batch = await readBatch(reader);
      if (!batch.length) {
        return;
      }
      for (const child of batch) {
        await visit(child, `${path}/`);
        if (!remaining) {
          return;
        }
      }
    }
  };
  for (const root of roots) {
    if (!remaining) {
      break;
    }
    await visit(root, '');
  }
  if (!remaining) {
    rows.push({ path: 'Folder scan', reason: 'Stopped at 5,000 entries' });
  }
  if (!rows.length) {
    rows.push({ path: 'Selection', reason: 'No files found' });
  }
  return rows;
};

/** Account for previous picks before opening any new file contents.
 * @param {Candidate[]} current - Existing selection
 * @param {Candidate[]} incoming - New candidates
 * @param {Limits} limits - Import constraints
 * @returns {Candidate[]} File candidates annotated with any reason they cannot be imported.
 */
export const filterFiles = (current, incoming, limits) => {
  const kept = current.filter(row => row.file && !row.reason);
  let count = kept.length;
  let size = kept.reduce((sum, row) => sum + (row.file?.size ?? 0), 0);
  return incoming.map(row => {
    const { file } = row;
    if (!file || row.reason) {
      return row;
    }
    let reason;
    if (!limits.accept(file)) {
      reason = 'Unsupported file type';
    } else if (!file.size) {
      reason = 'Empty file';
    } else if (count >= limits.maxFiles) {
      reason = 'File count limit reached';
    } else if (size + file.size > limits.maxBytes) {
      reason =
        file.size > limits.maxBytes
          ? 'File too large'
          : 'Total size limit exceeded';
    } else {
      count++;
      size += file.size;
    }
    return { ...row, reason };
  });
};
