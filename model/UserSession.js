const crypto = require("crypto")
const Model = require("../core/model")
const {query} = require("../core/db");

const SESSION_TTL_MS = (Number(process.env.SESSION_TTL_HOURS) || 8) * 60 * 60 * 1000

class UserSession extends Model {
    _table = "user_sessions"
    _columns = ['ID', 'user_id', 'token', 'expires', 'date_created']

    /**
     * Create a session with a cryptographically random token and an expiry in ms since epoch
     */
    async create( user_id ) {
        const token = crypto.randomBytes(20).toString('hex') // 40 chars, fits VARCHAR(45)
        const expires = Date.now() + SESSION_TTL_MS
        const result = await query(`INSERT INTO ${this._table} (user_id, token, expires) VALUES (?, ?, ?)`, [user_id, token, expires])
        if( !result ) return false
        return { user_id, token, expires }
    }

    /**
     * Returns [user] for a valid, unexpired token (without the password hash), or [] / false
     */
    async getUser( token ) {
        return await query(
            `SELECT users.ID, users.email, users.username, users.first_name, users.last_name, users.role, users.suspended_at, users.date_created
             FROM ${this._table} INNER JOIN users ON ${this._table}.user_id = users.ID
             WHERE ${this._table}.token=? AND ${this._table}.expires > ? LIMIT 1`,
            [token, Date.now()]
        )
    }
}

module.exports = UserSession
