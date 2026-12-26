/**
 * Joins rendered text without altering whitespace or dropping booleans.
 * @param {any} node - A node or list of children
 * @returns {string} Text in tree order
 */
export const joinedText = node => {
  if (node === null || typeof node !== 'object') {
    return node === null || node === undefined ? '' : String(node);
  }

  if (Array.isArray(node)) {
    return node.map(joinedText).join('');
  }

  return joinedText(node.props?.children);
};
