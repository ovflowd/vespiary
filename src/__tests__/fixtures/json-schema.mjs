/**
 * The subset of JSON Schema the Helm chart's values.schema.json uses: type,
 * enum, pattern, minLength, minimum, maximum, properties, additionalProperties:
 * false and items.
 */

/**
 * Checks for a plain object (not null, not an array).
 *
 * @param {unknown} value - Any value
 * @returns {value is Record<string, unknown>} True for plain objects
 */
export const isObject = value =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

/** @type {Record<string, (value: unknown) => boolean>} */
const TYPE_CHECKS = {
  object: isObject,
  array: Array.isArray,
  integer: Number.isInteger,
  null: value => value === null,
};

/**
 * Checks a value against one JSON Schema type name.
 *
 * @param {string} type - A JSON Schema type such as `string` or `integer`
 * @param {unknown} value - The value to check
 * @returns {boolean} True when the value has that type
 */
const matchesType = (type, value) =>
  TYPE_CHECKS[type]?.(value) ?? typeof value === type;

/**
 * Checks the string keywords: pattern and minLength.
 *
 * @param {any} schema - The schema node
 * @param {string} value - The string value
 * @param {string} at - Where the value is, for the messages
 * @returns {string[]} The problems
 */
const stringProblems = (schema, value, at) => [
  ...(schema.pattern && !new RegExp(schema.pattern).test(value)
    ? [`${at}: does not match the pattern`]
    : []),
  ...(schema.minLength !== undefined && value.length < schema.minLength
    ? [`${at}: too short`]
    : []),
];

/**
 * Checks the number keywords: minimum and maximum.
 *
 * @param {any} schema - The schema node
 * @param {number} value - The number value
 * @param {string} at - Where the value is, for the messages
 * @returns {string[]} The problems
 */
const numberProblems = (schema, value, at) => [
  ...(schema.minimum !== undefined && value < schema.minimum
    ? [`${at}: below ${schema.minimum}`]
    : []),
  ...(schema.maximum !== undefined && value > schema.maximum
    ? [`${at}: above ${schema.maximum}`]
    : []),
];

/**
 * Checks an object's keys against properties and additionalProperties: false,
 * recursing into known keys.
 *
 * @param {any} schema - The schema node
 * @param {Record<string, unknown>} value - The object value
 * @param {string} path - JSON pointer of the object
 * @returns {string[]} The problems
 */
const objectProblems = (schema, value, path) =>
  Object.entries(value).flatMap(([key, child]) => {
    const childSchema = schema.properties?.[key];

    if (childSchema) {
      return validateSchema(childSchema, child, `${path}/${key}`);
    }

    return schema.additionalProperties === false
      ? [`${path}/${key}: not allowed`]
      : [];
  });

/**
 * Validates a value against the schema subset the Helm chart uses.
 *
 * @param {any} schema - The schema (or schema node)
 * @param {unknown} value - The value to validate
 * @param {string} [path] - JSON pointer of the value, empty for the root
 * @returns {string[]} The problems, empty when `value` matches
 */
export const validateSchema = (schema, value, path = '') => {
  const at = path || '/';

  if (schema.type !== undefined) {
    /** @type {string[]} */
    const types = [schema.type].flat();

    if (!types.some(type => matchesType(type, value))) {
      return [`${at}: expected ${types.join(' or ')}`];
    }
  }

  return [
    ...(schema.enum && !schema.enum.includes(value)
      ? [`${at}: not one of ${schema.enum.join(', ')}`]
      : []),
    ...(typeof value === 'string' ? stringProblems(schema, value, at) : []),
    ...(typeof value === 'number' ? numberProblems(schema, value, at) : []),
    ...(isObject(value) ? objectProblems(schema, value, path) : []),
    ...(Array.isArray(value) && schema.items
      ? value.flatMap((item, index) =>
          validateSchema(schema.items, item, `${path}/${index}`)
        )
      : []),
  ];
};
