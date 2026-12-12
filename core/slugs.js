/**
 * Shop links (/s/<slug>). A slug is free only when no shop uses it now and no other shop used it
 * before: links a shop gives up stay in shop_slug_history, so old links and printed QR posters keep
 * pointing at that shop (and redirect to its current link) instead of at a stranger.
 * shops.slug and shop_slug_history.slug are each UNIQUE, so a race the checks miss still fails
 * with ER_DUP_ENTRY instead of saving a duplicate.
 */
const {slugify} = require("./helper")

const MIN_LENGTH = 3

/** Words that would look official or clash with app pages if used as a shop link */
const RESERVED = new Set([
    'admin', 'administrator', 'alfabeth', 'api', 'connect-my-service', 'connectmyservice', 'app', 'auth', 'billing', 'checkout', 'dashboard', 'help',
    'login', 'logout', 'manage', 'new', 'official', 'order', 'orders', 'pos', 'public', 'register', 'root',
    'settings', 'shop', 'shops', 'signin', 'signup', 'staff', 'store', 'support', 'system', 'www',
])

/** Why this (already slugified) value can't be a shop link, or null */
const slugProblem = (slug) => {
    if( slug.length < MIN_LENGTH ) return `The shop link needs at least ${MIN_LENGTH} letters or numbers`
    if( RESERVED.has(slug) ) return `"${slug}" is reserved. Try something more specific, like your shop's name.`
    return null
}

/**
 * Whether another shop holds the slug, now or in its history. q runs inside a transaction:
 * FOR UPDATE locks the history entry (or the gap where it would go), so a shop giving the slug up
 * at the same moment has to wait for us, and we see it afterwards.
 */
const takenByOther = async (q, slug, shop_id = null) => {
    const past = await q(`SELECT shop_id FROM shop_slug_history WHERE slug = ? FOR UPDATE`, [slug])
    if( past.length && past[0].shop_id !== shop_id ) return true
    const now = await q(`SELECT ID FROM shops WHERE slug = ? FOR UPDATE`, [slug])
    return now.length > 0 && now[0].ID !== shop_id
}

/** First free slug for a new shop's name: "mels-cafe", then "mels-cafe-2", "mels-cafe-3" … */
const freeSlugFor = async (q, name) => {
    let base = slugify(name).slice(0, 50)
    if( !base ) base = 'my-shop'
    if( slugProblem(base) ) base = `${base}-shop`.slice(0, 50)
    for( let n = 1; ; n++ ) {
        const slug = n === 1 ? base : `${base}-${n}`
        if( !await takenByOther(q, slug) ) return slug
    }
}

/**
 * Moves the shop to a new link inside transaction q. The old link goes into the shop's history;
 * switching back to an old link of its own takes it out again. Throws {status, message} when the
 * link is taken; database errors (ER_DUP_ENTRY on a race) are thrown as they are.
 */
const moveShopSlug = async (q, shop_id, from, to) => {
    if( await takenByOther(q, to, shop_id) ) throw {status: 409, message: `"${to}" is already used by another shop. Try another one.`}
    await q(`DELETE FROM shop_slug_history WHERE slug = ? AND shop_id = ?`, [to, shop_id])
    await q(`INSERT INTO shop_slug_history (slug, shop_id) VALUES (?, ?)`, [from, shop_id])
    await q(`UPDATE shops SET slug = ? WHERE ID = ?`, [to, shop_id])
}

module.exports = { slugProblem, freeSlugFor, moveShopSlug, RESERVED, MIN_LENGTH }
