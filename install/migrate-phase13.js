/**
 * Phase 13 migration: senior citizen and PWD discounts (RA 9994 / RA 10754).
 * Run after migrate-phase12.js. Safe to run more than once.
 *  - shops.vat_registered: prices include 12% VAT, so senior/PWD sales drop the VAT before the 20% discount
 *  - shops.tin: printed on receipts
 *  - transactions.discount_holders: the senior/PWD cardholders on the sale (JSON [{kind, name, id_no}])
 *  - transactions.party_size: restaurants, diners sharing the bill (the discount covers the cardholders' share)
 *  - transactions.vat_exempt / transactions.discount: the amounts taken off
 *
 * Usage (from the server folder):  node install/migrate-phase13.js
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
    if( !await hasColumn('transactions', 'service_charge') ) throw new Error('Run install/migrate-phase12.js first')

    const columns = [
        ['shops', 'vat_registered', `TINYINT(1) NOT NULL DEFAULT 0 AFTER receipt_footer`],
        ['shops', 'tin', `VARCHAR(20) NULL AFTER vat_registered`],
        ['transactions', 'discount_holders', `JSON NULL AFTER service_charge`],
        ['transactions', 'party_size', `INT NULL AFTER discount_holders`],
        ['transactions', 'vat_exempt', `DECIMAL(10,2) NOT NULL DEFAULT 0 AFTER party_size`],
        ['transactions', 'discount', `DECIMAL(10,2) NOT NULL DEFAULT 0 AFTER vat_exempt`],
    ]
    for( const [table, name, definition] of columns ) {
        if( await hasColumn(table, name) ) continue
        await q(`ALTER TABLE ${table} ADD COLUMN ${name} ${definition}`)
        console.log(`- added ${table}.${name}`)
    }

    await db.end()
    console.log('Phase 13 migration complete.')
}

main().catch(e => {
    console.error('Migration failed:', e.message)
    process.exit(1)
})
