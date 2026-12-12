/**
 * Shop color themes. The browser maps each name to a color palette (store-pos/src/core/branding.ts);
 * the server only checks the name is one of these. NULL / 'teal' is the app's default look.
 */
const ACCENTS = ['teal', 'emerald', 'green', 'sky', 'blue', 'indigo', 'violet', 'purple', 'pink', 'rose', 'red', 'orange', 'amber', 'stone']

const validAccent = (value) => typeof value === 'string' && ACCENTS.includes(value)

module.exports = {ACCENTS, validAccent}
