/**
 * Saves a generated file through a temporary link.
 *
 * @param {Blob} blob - The content
 * @param {string} filename - The suggested name
 */
export const downloadBlob = (blob, filename) => {
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = filename;
  link.click();
  // Revoking at once can cancel the download before the browser reads it.
  setTimeout(() => URL.revokeObjectURL(url), 1000);
};
