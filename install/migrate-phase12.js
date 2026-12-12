/**
 * Phase 12 migration: the register adapts to the kind of shop.
 * Run after migrate-phase11.js. Safe to run more than once.
 *  - transactions.order_type: dine_in, takeout or delivery (restaurants and cafés); NULL otherwise
 *  - transactions.table_no: the dine-in table, when the shop has tables
 *  - transactions.service_charge: amount added on top of the items (restaurant service charge, dine-in only)
 *
 * Usage (from the server folder):  node install/migrate-phase12.js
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
    if( !await hasColumn('shops', 'business_type') ) throw new Error('Run install/migrate-phase11.js first')

    if( !await hasColumn('transactions', 'order_type') ) {
        await q(`ALTER TABLE transactions ADD COLUMN order_type VARCHAR(20) NULL AFTER source`)
        console.log('- added transactions.order_type')
    }
    if( !await hasColumn('transactions', 'table_no') ) {
        await q(`ALTER TABLE transactions ADD COLUMN table_no VARCHAR(20) NULL AFTER order_type`)
        console.log('- added transactions.table_no')
    }
    if( !await hasColumn('transactions', 'service_charge') ) {
        await q(`ALTER TABLE transactions ADD COLUMN service_charge DECIMAL(10,2) NOT NULL DEFAULT 0 AFTER table_no`)
        console.log('- added transactions.service_charge')
    }

    await db.end()
    console.log('Phase 12 migration complete.')
}

main().catch(e => {
    console.error('Migration failed:', e.message)
    process.exit(1)
})
