/**
 * Every element node of a tree, depth first, without calling components.
 *
 * @param {any} node - A node of the html tag's output
 * @returns {any[]} The nodes
 */
export const nodes = node => {
  if (node === null || typeof node !== 'object') {
    return [];
  }

  if (Array.isArray(node)) {
    return node.flatMap(nodes);
  }

  return [node, ...nodes(node.props?.children)];
};

/**
 * Expands the components a test can call without a browser renderer.
 *
 * @param {(type: Function) => boolean} canRender - Which components to call
 * @returns {(node: any) => any} A renderer that leaves other components intact
 */
export const renderer = canRender => {
  /**
   * @param {any} node - A node or list of children
   * @returns {any} The expanded tree
   */
  const expand = node => {
    if (node === null || typeof node !== 'object') {
      return node;
    }

    if (Array.isArray(node)) {
      return node.map(expand);
    }

    if (typeof node.type === 'function' && canRender(node.type)) {
      return expand(node.type(node.props));
    }

    return {
      ...node,
      props: { ...node.props, children: expand(node.props?.children) },
    };
  };

  return expand;
};

/**
 * Every text child of a rendered tree, in order, without calling components.
 *
 * @param {any} node - A node of the html tag's output
 * @returns {string[]} The text pieces
 */
export const textPieces = node => {
  if (node === null || node === undefined || typeof node === 'boolean') {
    return [];
  }

  if (Array.isArray(node)) {
    return node.flatMap(textPieces);
  }

  if (typeof node !== 'object') {
    return [String(node)];
  }

  return textPieces(node.props?.children);
};
