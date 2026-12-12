/**
 * Phase 10 migration: product details for staff and customers.
 * Run after migrate-phase9.js. Safe to run more than once.
 *  - products.description: optional free text (what's included, ingredients, allergens …)
 *  - products.calories: optional calories (kcal) per serving
 *
 * Usage (from the server folder):  node install/migrate-phase10.js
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
    if( !await hasColumn('order_items', 'modifiers') ) throw new Error('Run install/migrate-phase9.js first')

    if( !await hasColumn('products', 'description') ) {
        await q(`ALTER TABLE products ADD COLUMN description TEXT NULL AFTER name`)
        console.log('- added products.description')
    }
    if( !await hasColumn('products', 'calories') ) {
        await q(`ALTER TABLE products ADD COLUMN calories INT UNSIGNED NULL AFTER description`)
        console.log('- added products.calories')
    }

    await db.end()
    console.log('Phase 10 migration complete.')
}

main().catch(e => {
    console.error('Migration failed:', e.message)
    process.exit(1)
})
