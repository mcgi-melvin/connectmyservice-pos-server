/**
 * Customer sign-in on a shop's page: no passwords. The customer types their email, gets a 6-digit code, and is signed in
 * for 60 days on that device. Accounts belong to one shop. Tokens and codes are stored only as SHA-256 hashes.
 * The browser sends the session as the X-Customer-Token header.
 */
const crypto = require("crypto")
const {query} = require("./db")

const SESSION_DAYS = 60
const CODE_MINUTES = 10
const MAX_ATTEMPTS = 5
const HEADER = 'X-Customer-Token'

const sha = (value) => crypto.createHash('sha256').update(String(value)).digest('hex')

const createSession = async (customer_id) => {
    const token = crypto.randomBytes(24).toString('hex')
    await query(`INSERT INTO customer_sessions (token_hash, customer_id, expires) VALUES (?, ?, ?)`,
        [sha(token), customer_id, Date.now() + SESSION_DAYS * 24 * 60 * 60 * 1000])
    return token
}

const tokenOf = (req) => {
    const token = (req.get(HEADER) || '').trim()
    return /^[a-f0-9]{48}$/.test(token) ? token : null
}

/** The signed-in customer of this shop, or null */
const customerFromRequest = async (req, shop_id) => {
    const token = tokenOf(req)
    if( !token ) return null
    const row = (await query(
        `SELECT c.* FROM customer_sessions s INNER JOIN customers c ON c.ID = s.customer_id
         WHERE s.token_hash = ? AND s.expires > ? AND c.shop_id = ? AND c.account_since IS NOT NULL LIMIT 1`,
        [sha(token), Date.now(), shop_id]
    ) || [])[0]
    return row || null
}

const endSession = async (req) => {
    const token = tokenOf(req)
    if( token ) await query(`DELETE FROM customer_sessions WHERE token_hash = ?`, [sha(token)])
}

/** A new code for this email at this shop (older ones stop working). Returns the code to email. */
const newCode = async (shop_id, email) => {
    const code = String(crypto.randomInt(0, 1000000)).padStart(6, '0')
    await query(`DELETE FROM customer_login_codes WHERE shop_id = ? AND email = ?`, [shop_id, email])
    await query(`INSERT INTO customer_login_codes (shop_id, email, code_hash, expires) VALUES (?, ?, ?, ?)`,
        [shop_id, email, sha(`${shop_id}:${email}:${code}`), Date.now() + CODE_MINUTES * 60 * 1000])
    return code
}

/**
 * Checks a code. consume: false leaves it usable (when the customer still has to fill in their details).
 * Returns 'ok', 'wrong' or 'expired'.
 */
const checkCode = async (shop_id, email, code, consume = true) => {
    const row = (await query(`SELECT * FROM customer_login_codes WHERE shop_id = ? AND email = ? ORDER BY ID DESC LIMIT 1`, [shop_id, email]) || [])[0]
    if( !row || Number(row.expires) < Date.now() || Number(row.attempts) >= MAX_ATTEMPTS ) return 'expired'
    const expected = Buffer.from(row.code_hash, 'hex')
    const given = Buffer.from(sha(`${shop_id}:${email}:${String(code || '').trim()}`), 'hex')
    if( !crypto.timingSafeEqual(expected, given) ) {
        await query(`UPDATE customer_login_codes SET attempts = attempts + 1 WHERE ID = ?`, [row.ID])
        return 'wrong'
    }
    if( consume ) await query(`DELETE FROM customer_login_codes WHERE ID = ?`, [row.ID])
    return 'ok'
}

/** Clears out expired sessions and codes (called hourly) */
const sweepCustomerAuth = () => Promise.all([
    query(`DELETE FROM customer_sessions WHERE expires < ?`, [Date.now()]),
    query(`DELETE FROM customer_login_codes WHERE expires < ?`, [Date.now() - 60 * 60 * 1000]),
])

module.exports = { HEADER, createSession, customerFromRequest, endSession, newCode, checkCode, sweepCustomerAuth, CODE_MINUTES }
