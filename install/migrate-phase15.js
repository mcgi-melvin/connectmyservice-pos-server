/**
 * Phase 15 migration: handier online ordering.
 * Run after migrate-phase14.js. Safe to run more than once.
 *  shops
 *   - hours: weekly opening hours as JSON (core/hours.js); NULL = always open
 *   - prep_minutes: usual time to prepare an order (first pickup slot, "ready around" estimate)
 *   - order_ahead: customers may schedule an order for later, including while the shop is closed
 *   - delivery_zones: JSON [{name, fee}]; when set, the delivery fee depends on the customer's area
 *   - messenger, viber: contact buttons on the shop page
 *   - qr_enabled, qr_image, qr_label: GCash / Maya QR payment checked by the shop (no PayMongo needed)
 *  orders
 *   - payment_method gains 'qr'; payment_ref and payment_proof (screenshot file, private)
 *   - scheduled_for (NULL = as soon as possible), ready_at (estimate set by the shop)
 *   - landmark, delivery_zone, latitude, longitude
 *
 * Usage (from the server folder):  node install/migrate-phase15.js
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
    const columnType = async (table, name) => ((await q(
        `SELECT COLUMN_TYPE AS type FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ? AND COLUMN_NAME = ?`,
        [table, name]
    ))[0] || {}).type || null
    if( !await columnType('shops', 'accent') ) throw new Error('Run install/migrate-phase14.js first')

    const columns = [
        ['shops', 'messenger', `VARCHAR(100) NULL AFTER phone`],
        ['shops', 'viber', `VARCHAR(40) NULL AFTER messenger`],
        ['shops', 'delivery_zones', `JSON NULL AFTER delivery_fee`],
        ['shops', 'hours', `JSON NULL AFTER opening_hours`],
        ['shops', 'prep_minutes', `SMALLINT NOT NULL DEFAULT 20 AFTER hours`],
        ['shops', 'order_ahead', `TINYINT(1) NOT NULL DEFAULT 1 AFTER prep_minutes`],
        ['shops', 'qr_enabled', `TINYINT(1) NOT NULL DEFAULT 0 AFTER paymongo_mode`],
        ['shops', 'qr_image', `VARCHAR(100) NULL AFTER qr_enabled`],
        ['shops', 'qr_label', `VARCHAR(100) NULL AFTER qr_image`],
        ['orders', 'scheduled_for', `DATETIME NULL AFTER fulfillment`],
        ['orders', 'ready_at', `DATETIME NULL AFTER scheduled_for`],
        ['orders', 'payment_ref', `VARCHAR(60) NULL AFTER payment_status`],
        ['orders', 'payment_proof', `VARCHAR(100) NULL AFTER payment_ref`],
        ['orders', 'landmark', `VARCHAR(255) NULL AFTER address`],
        ['orders', 'delivery_zone', `VARCHAR(60) NULL AFTER landmark`],
        ['orders', 'latitude', `DECIMAL(9,6) NULL AFTER delivery_zone`],
        ['orders', 'longitude', `DECIMAL(9,6) NULL AFTER latitude`],
    ]
    for( const [table, name, definition] of columns ) {
        if( await columnType(table, name) ) continue
        await q(`ALTER TABLE ${table} ADD COLUMN ${name} ${definition}`)
        console.log(`- added ${table}.${name}`)
    }

    if( !(await columnType('orders', 'payment_method')).includes("'qr'") ) {
        await q(`ALTER TABLE orders MODIFY payment_method ENUM('cash', 'online', 'qr') NOT NULL DEFAULT 'cash'`)
        console.log(`- orders.payment_method now accepts 'qr'`)
    }

    await db.end()
    console.log('Phase 15 migration complete.')
}

main().catch(e => {
    console.error('Migration failed:', e.message)
    process.exit(1)
})
