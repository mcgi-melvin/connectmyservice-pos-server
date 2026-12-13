/**
 * Phase 18 migration: add-on quantities (e.g. 3× Extra rice).
 * Run after migrate-phase17.js. Safe to run more than once.
 *  - modifier_options.max_quantity: how many of one option can go on one item (1 = pick once, as before)
 *  - sold lines keep the quantity inside their modifiers JSON ({ group, name, price, quantity }), so no other column changes
 *
 * Usage (from the server folder):  node install/migrate-phase18.js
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
    if( !await hasColumn('orders', 'payment_channel') ) throw new Error('Run install/migrate-phase17.js first')

    if( !await hasColumn('modifier_options', 'max_quantity') ) {
        await q(`ALTER TABLE modifier_options ADD COLUMN max_quantity INT NOT NULL DEFAULT 1 AFTER price`)
        console.log('- added modifier_options.max_quantity')
    }

    await db.end()
    console.log('Phase 18 migration complete.')
}

main().catch(e => {
    console.error('Migration failed:', e.message)
    process.exit(1)
})
