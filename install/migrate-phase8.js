/**
 * Phase 8 migration: optional barcodes (coffee shops, eateries and other stores whose items have no barcode).
 * Run after migrate-phase7.js. Safe to run more than once.
 *  - products.barcode becomes NULL-able. The unique (shop_id, barcode) key stays: MySQL allows many NULLs.
 *
 * Usage (from the server folder):  node install/migrate-phase8.js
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
    const column = async (table, name) => (await q(
        `SELECT IS_NULLABLE FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ? AND COLUMN_NAME = ?`,
        [table, name]
    ))[0]

    if( !await column('products', 'image') ) throw new Error('Run install/migrate-phase7.js first')

    const barcode = await column('products', 'barcode')
    if( barcode && barcode.IS_NULLABLE !== 'YES' ) {
        await q(`ALTER TABLE products MODIFY COLUMN barcode VARCHAR(100) NULL`)
        console.log('- products.barcode is now optional')
    }
    // Empty strings left by older clients become NULL so they don't clash on the unique key
    const cleared = await q(`UPDATE products SET barcode = NULL WHERE barcode = ''`)
    if( cleared.affectedRows ) console.log(`- cleared ${cleared.affectedRows} empty barcode(s)`)

    await db.end()
    console.log('Phase 8 migration complete.')
}

main().catch(e => {
    console.error('Migration failed:', e.message)
    process.exit(1)
})
