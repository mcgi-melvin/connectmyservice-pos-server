/**
 * Phase 17 migration: several payment QR codes per shop (GCash, Maya, BPI …).
 * Run after migrate-phase16.js. Safe to run more than once.
 *  - shops.qr_codes: JSON [{id, provider, label, image}] (see core/qrCodes.js)
 *  - a shop's single QR from phase 15 (qr_image, qr_label) is copied into qr_codes, then those two columns are dropped
 *  - orders.payment_channel: which QR the customer paid with (e.g. "BPI")
 *
 * Usage (from the server folder):  node install/migrate-phase17.js
 */
require('dotenv').config()

const crypto = require('crypto')
const mysql = require('mysql2/promise')

/** Best guess at the provider of a phase 15 QR, from its label */
const guessProvider = (label) => {
    const text = String(label || '').toLowerCase()
    for( const [needle, provider] of [['gcash', 'GCash'], ['maya', 'Maya'], ['bpi', 'BPI'], ['bdo', 'BDO'], ['union', 'UnionBank'], ['metrobank', 'Metrobank'], ['landbank', 'Landbank'], ['gotyme', 'GoTyme']] )
        if( text.includes(needle) ) return provider
    return 'QR Ph'
}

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
    const tables = await q(`SELECT 1 FROM information_schema.TABLES WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'shop_slug_history'`)
    if( !tables.length ) throw new Error('Run install/migrate-phase16.js first')

    if( !await hasColumn('shops', 'qr_codes') ) {
        await q(`ALTER TABLE shops ADD COLUMN qr_codes JSON NULL AFTER qr_enabled`)
        console.log('- added shops.qr_codes')
    }
    if( await hasColumn('shops', 'qr_image') ) {
        const rows = await q(`SELECT ID, qr_image, qr_label FROM shops WHERE qr_image IS NOT NULL AND qr_codes IS NULL`)
        for( const row of rows ) {
            const codes = [{ id: crypto.randomBytes(6).toString('hex'), provider: guessProvider(row.qr_label), label: row.qr_label || null, image: row.qr_image }]
            await q(`UPDATE shops SET qr_codes = ? WHERE ID = ?`, [JSON.stringify(codes), row.ID])
        }
        if( rows.length ) console.log(`- copied ${rows.length} shop QR code(s) into shops.qr_codes`)
        await q(`ALTER TABLE shops DROP COLUMN qr_label, DROP COLUMN qr_image`)
        console.log('- dropped shops.qr_image and shops.qr_label')
    }
    if( !await hasColumn('orders', 'payment_channel') ) {
        await q(`ALTER TABLE orders ADD COLUMN payment_channel VARCHAR(40) NULL AFTER payment_status`)
        console.log('- added orders.payment_channel')
    }

    await db.end()
    console.log('Phase 17 migration complete.')
}

main().catch(e => {
    console.error('Migration failed:', e.message)
    process.exit(1)
})
