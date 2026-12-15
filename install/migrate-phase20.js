/**
 * Phase 20 migration: customers, customer accounts and loyalty.
 * Run after migrate-phase19.js. Safe to run more than once.
 *  - customers: each shop's customer list, one row per mobile number (phone_key)
 *  - orders.customer_id, transactions.customer_id: who bought (optional on register sales)
 *  - customer_sessions, customer_login_codes: customers sign in to a shop's page with a code sent to their email
 *  - loyalty_events: stamps earned and rewards redeemed; shops.loyalty_* settings; plans.loyalty (paid feature)
 *  - campaigns: emails a shop sent to its customers
 * Existing online orders are turned into customers (matched by mobile number) and linked, with their sales.
 *
 * Usage (from the server folder):  node install/migrate-phase20.js
 */
require('dotenv').config()

const crypto = require('crypto')
const mysql = require('mysql2/promise')
const {phoneKey} = require('../core/phone')

const main = async () => {
    const db = await mysql.createConnection({
        host: process.env.DB_HOST,
        user: process.env.DB_USER,
        password: process.env.DB_PASS,
        database: process.env.DB_NAME,
        supportBigNumbers: true,
    })
    const q = async (sql, params = []) => (await db.query(sql, params))[0]
    const hasColumn = async (table, name) => (await q(
        `SELECT 1 FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ? AND COLUMN_NAME = ?`,
        [table, name]
    )).length > 0
    const hasIndex = async (table, name) => (await q(
        `SELECT 1 FROM information_schema.STATISTICS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ? AND INDEX_NAME = ?`,
        [table, name]
    )).length > 0
    const addColumn = async (table, name, definition) => {
        if( await hasColumn(table, name) ) return
        await q(`ALTER TABLE ${table} ADD COLUMN ${name} ${definition}`)
        console.log(`- added ${table}.${name}`)
    }
    if( !await hasColumn('modifier_options', 'show_on') ) throw new Error('Run install/migrate-phase19.js first')

    // Same charset as shops.ID, so joins on shop_id and transaction IDs compare cleanly
    const idCol = (await q(
        `SELECT CHARACTER_SET_NAME AS cs, COLLATION_NAME AS co FROM information_schema.COLUMNS
         WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'shops' AND COLUMN_NAME = 'ID'`
    ))[0]
    const charset = `DEFAULT CHARSET=${idCol.cs} COLLATE=${idCol.co}`

    await q(`CREATE TABLE IF NOT EXISTS customers (
        ID BIGINT NOT NULL AUTO_INCREMENT PRIMARY KEY,
        shop_id VARCHAR(45) NOT NULL,
        name VARCHAR(100) NOT NULL,
        phone VARCHAR(40) NOT NULL,
        phone_key VARCHAR(20) NOT NULL,
        email VARCHAR(100) NULL,
        address VARCHAR(255) NULL,
        landmark VARCHAR(255) NULL,
        delivery_zone VARCHAR(100) NULL,
        birthday DATE NULL,
        note VARCHAR(500) NULL,
        tags VARCHAR(255) NULL,
        marketing_opt_in TINYINT(1) NOT NULL DEFAULT 0,
        stamps INT NOT NULL DEFAULT 0,
        account_email VARCHAR(100) NULL,
        account_since DATETIME NULL,
        unsub_token VARCHAR(45) NOT NULL,
        first_seen DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
        last_seen DATETIME NULL,
        date_created DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
        date_updated DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
        UNIQUE KEY customers_shop_phone (shop_id, phone_key),
        UNIQUE KEY customers_unsub (unsub_token),
        KEY customers_shop_account (shop_id, account_email),
        KEY customers_shop_seen (shop_id, last_seen)
    ) ${charset}`)
    console.log('- customers ready')

    await q(`CREATE TABLE IF NOT EXISTS customer_sessions (
        token_hash CHAR(64) NOT NULL PRIMARY KEY,
        customer_id BIGINT NOT NULL,
        expires BIGINT NOT NULL,
        date_created DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
        KEY customer_sessions_customer (customer_id)
    ) ${charset}`)
    await q(`CREATE TABLE IF NOT EXISTS customer_login_codes (
        ID BIGINT NOT NULL AUTO_INCREMENT PRIMARY KEY,
        shop_id VARCHAR(45) NOT NULL,
        email VARCHAR(100) NOT NULL,
        code_hash CHAR(64) NOT NULL,
        expires BIGINT NOT NULL,
        attempts INT NOT NULL DEFAULT 0,
        date_created DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
        KEY customer_login_codes_email (shop_id, email)
    ) ${charset}`)
    console.log('- customer sign-in tables ready')

    await q(`CREATE TABLE IF NOT EXISTS loyalty_events (
        ID BIGINT NOT NULL AUTO_INCREMENT PRIMARY KEY,
        shop_id VARCHAR(45) NOT NULL,
        customer_id BIGINT NOT NULL,
        type VARCHAR(20) NOT NULL,
        stamps INT NOT NULL DEFAULT 0,
        reward VARCHAR(100) NULL,
        transaction_id VARCHAR(45) NULL,
        user_id VARCHAR(45) NULL,
        note VARCHAR(255) NULL,
        date_created DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
        KEY loyalty_events_customer (customer_id, date_created),
        KEY loyalty_events_transaction (transaction_id)
    ) ${charset}`)
    await q(`CREATE TABLE IF NOT EXISTS campaigns (
        ID BIGINT NOT NULL AUTO_INCREMENT PRIMARY KEY,
        shop_id VARCHAR(45) NOT NULL,
        user_id VARCHAR(45) NULL,
        subject VARCHAR(150) NOT NULL,
        body TEXT NOT NULL,
        audience VARCHAR(255) NOT NULL,
        recipients INT NOT NULL DEFAULT 0,
        sent INT NOT NULL DEFAULT 0,
        status VARCHAR(20) NOT NULL DEFAULT 'sending',
        date_created DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
        KEY campaigns_shop (shop_id, date_created)
    ) ${charset}`)
    console.log('- loyalty and campaign tables ready')

    await addColumn('orders', 'customer_id', 'BIGINT NULL')
    if( !await hasIndex('orders', 'orders_customer') ) await q(`ALTER TABLE orders ADD KEY orders_customer (shop_id, customer_id)`)
    await addColumn('transactions', 'customer_id', 'BIGINT NULL')
    if( !await hasIndex('transactions', 'transactions_customer') ) await q(`ALTER TABLE transactions ADD KEY transactions_customer (shop_id, customer_id)`)

    await addColumn('shops', 'loyalty_enabled', 'TINYINT(1) NOT NULL DEFAULT 0')
    await addColumn('shops', 'stamps_needed', 'INT NOT NULL DEFAULT 10')
    await addColumn('shops', 'stamp_min_spend', 'DECIMAL(10,2) NOT NULL DEFAULT 0')
    await addColumn('shops', 'stamp_reward', 'VARCHAR(100) NULL')
    await addColumn('shops', 'birthday_reward', 'VARCHAR(100) NULL')
    await addColumn('shops', 'welcome_reward', 'VARCHAR(100) NULL')

    if( !await hasColumn('plans', 'loyalty') ) {
        await q(`ALTER TABLE plans ADD COLUMN loyalty TINYINT(1) NOT NULL DEFAULT 0 AFTER exports`)
        // Paid plans get rewards and customer emails; the free plan keeps the customer list
        await q(`UPDATE plans SET loyalty = 1 WHERE price > 0`)
        console.log('- added plans.loyalty (on for paid plans)')
    }

    // Past online orders become customers, matched by mobile number. Newest details win.
    const orders = await q(
        `SELECT ID, shop_id, transaction_id, customer_name, customer_phone, customer_email, address, landmark, delivery_zone, date_created
         FROM orders WHERE customer_id IS NULL ORDER BY date_created ASC`
    )
    let linked = 0
    for( const o of orders ) {
        const key = phoneKey(o.customer_phone)
        if( !key ) continue
        await q(
            `INSERT INTO customers (shop_id, name, phone, phone_key, email, address, landmark, delivery_zone, unsub_token, first_seen, last_seen)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
             ON DUPLICATE KEY UPDATE name = VALUES(name), phone = VALUES(phone), email = COALESCE(VALUES(email), email),
                address = COALESCE(VALUES(address), address), landmark = COALESCE(VALUES(landmark), landmark),
                delivery_zone = COALESCE(VALUES(delivery_zone), delivery_zone), last_seen = GREATEST(COALESCE(last_seen, VALUES(last_seen)), VALUES(last_seen))`,
            [o.shop_id, o.customer_name, o.customer_phone, key, o.customer_email || null, o.address || null, o.landmark || null, o.delivery_zone || null,
                crypto.randomBytes(20).toString('hex'), o.date_created, o.date_created]
        )
        const c = (await q(`SELECT ID FROM customers WHERE shop_id = ? AND phone_key = ?`, [o.shop_id, key]))[0]
        await q(`UPDATE orders SET customer_id = ? WHERE ID = ?`, [c.ID, o.ID])
        if( o.transaction_id ) await q(`UPDATE transactions SET customer_id = ? WHERE ID = ? AND customer_id IS NULL`, [c.ID, o.transaction_id])
        linked++
    }
    console.log(`- linked ${linked} past online orders to customers`)

    await db.end()
    console.log('Phase 20 migration complete.')
}

main().catch(e => {
    console.error('Migration failed:', e.message)
    process.exit(1)
})
