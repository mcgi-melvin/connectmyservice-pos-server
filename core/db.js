require('dotenv').config()

const
    mysql = require('mysql2/promise')

/**
 * One shared pool for the whole process.
 * (Previously a new pool was created for every query, which exhausts connections under load.)
 */
let pool = null

const getPool = () => {
    if( !pool ) {
        pool = mysql.createPool({
            host: process.env.DB_HOST,
            user: process.env.DB_USER,
            password: process.env.DB_PASS,
            database: process.env.DB_NAME,
            namedPlaceholders: true,
            // BIGINT ids (UUID_SHORT) exceed JS's safe integer range; return those as strings so they survive JSON
            supportBigNumbers: true,
            // DECIMAL money and quantities come back as JS numbers (not strings)
            decimalNumbers: true,
            waitForConnections: true,
            connectionLimit: 10,
            maxIdle: 10, // max idle connections, the default value is the same as `connectionLimit`
            idleTimeout: 60000, // idle connections timeout, in milliseconds, the default value 60000
            queueLimit: 0,
            enableKeepAlive: true,
            keepAliveInitialDelay: 0,
        })
    }
    return pool
}

const query = async (sql, params) => {
    try {
        const [result] = await getPool().execute(sql, params)
        return result
    } catch (e) {
        console.log( e )
        return false
    }
}

/**
 * Runs fn(q) inside one database transaction. q(sql, params) throws on error (unlike query),
 * so any failure rolls everything back. Returns fn's result.
 */
const withTransaction = async (fn) => {
    const conn = await getPool().getConnection()
    try {
        await conn.beginTransaction()
        const q = async (sql, params) => (await conn.execute(sql, params))[0]
        const result = await fn(q)
        await conn.commit()
        return result
    } catch (e) {
        try { await conn.rollback() } catch (_) {}
        throw e
    } finally {
        conn.release()
    }
}

/** Retries a transaction on duplicate-number races and deadlocks */
const withRetry = async (fn, attempts = 5) => {
    for( let i = 1; ; i++ ) {
        try {
            return await withTransaction(fn)
        } catch (e) {
            const retryable = ['ER_DUP_ENTRY', 'ER_LOCK_DEADLOCK', 'ER_LOCK_WAIT_TIMEOUT'].includes(e && e.code)
            if( !retryable || i >= attempts ) throw e
        }
    }
}

module.exports = { query, withTransaction, withRetry }
