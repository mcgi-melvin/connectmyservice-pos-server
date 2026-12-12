/**
 * Phase 7 migration: product photos. Run after migrate-phase6.js. Safe to run more than once.
 *  - products.image: file name of the product's photo in uploads/products (NULL = no photo).
 *
 * Usage (from the server folder):  node install/migrate-phase7.js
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

    if( !await hasColumn('products', 'base_unit') ) throw new Error('Run install/migrate-phase6.js first')

    if( !await hasColumn('products', 'image') ) {
        await q(`ALTER TABLE products ADD COLUMN image VARCHAR(100) NULL AFTER name`)
        console.log('- added products.image')
    }

    await db.end()
    console.log('Phase 7 migration complete.')
}

main().catch(e => {
    console.error('Migration failed:', e.message)
    process.exit(1)
})
