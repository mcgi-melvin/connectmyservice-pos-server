/**
 * Phase 14 migration: shop branding.
 * Run after migrate-phase13.js. Safe to run more than once.
 *  - shops.logo: logo file name (stored in UPLOAD_DIR/logos, served at /uploads/logos)
 *  - shops.accent: color theme name, see core/branding.js (NULL = the default teal)
 *
 * Usage (from the server folder):  node install/migrate-phase14.js
 */
require('dotenv').config()

const mysql = require('mysql2/promise')

const main = async () => {
    const db = await mysql.createConnection({
        host: process.env.DB_HOST,
        user: process.env.DB_USER,
        password: process.env.DB_PASS,
        database: process.env.DB_NAME,
    })
    const q = async (sql, params = []) => (await db.query(sql, params))[0]
    const hasColumn = async (table, name) => (await q(
        `SELECT 1 FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ? AND COLUMN_NAME = ?`,
        [table, name]
    )).length > 0
    if( !await hasColumn('transactions', 'discount') ) throw new Error('Run install/migrate-phase13.js first')

    const columns = [
        ['shops', 'logo', `VARCHAR(100) NULL AFTER tin`],
        ['shops', 'accent', `VARCHAR(20) NULL AFTER logo`],
    ]
    for( const [table, name, definition] of columns ) {
        if( await hasColumn(table, name) ) continue
        await q(`ALTER TABLE ${table} ADD COLUMN ${name} ${definition}`)
        console.log(`- added ${table}.${name}`)
    }

    await db.end()
    console.log('Phase 14 migration complete.')
}

main().catch(e => {
    console.error('Migration failed:', e.message)
    process.exit(1)
})
