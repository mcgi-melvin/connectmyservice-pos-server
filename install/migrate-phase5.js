/**
 * Phase 5 migration: plans, subscriptions, suspension, platform admin log. Run after migrate-phase4.js.
 * Safe to run more than once.
 *  - plans: Free and Pro to start with (prices and limits can be changed later in the admin dashboard)
 *  - shops: plan, plan expiry, suspension. Shops that already exist keep everything they have
 *    (Pro with no expiry), so nobody loses features because of this upgrade.
 *  - users: suspension, last sign-in
 *  - new tables: subscription_payments, admin_log
 *
 * Usage (from the server folder):  node install/migrate-phase5.js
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
    const log = (msg) => console.log(`- ${msg}`)
    const columnExists = async (table, column) => (await q(
        `SELECT 1 FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ? AND COLUMN_NAME = ?`,
        [table, column]
    )).length > 0
    const addColumn = async (table, column, definition) => {
        if( await columnExists(table, column) ) return false
        await q(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`)
        log(`added ${table}.${column}`)
        return true
    }

    if( !await columnExists('transactions', 'receipt_no') ) throw new Error('Run install/migrate-phase4.js first')

    const idCol = (await q(
        `SELECT CHARACTER_SET_NAME AS cs, COLLATION_NAME AS co FROM information_schema.COLUMNS
         WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'shops' AND COLUMN_NAME = 'ID'`
    ))[0]
    const TABLE_OPTS = `DEFAULT CHARSET=${idCol.cs} COLLATE=${idCol.co}`

    await q(`CREATE TABLE IF NOT EXISTS plans (
        code VARCHAR(20) NOT NULL,
        name VARCHAR(50) NOT NULL,
        description VARCHAR(255),
        price DECIMAL(10,2) NOT NULL DEFAULT 0,
        period_days INT NOT NULL DEFAULT 30,
        max_products INT NULL,
        max_staff INT NULL,
        online_orders TINYINT(1) NOT NULL DEFAULT 1,
        online_payments TINYINT(1) NOT NULL DEFAULT 0,
        exports TINYINT(1) NOT NULL DEFAULT 0,
        sort INT NOT NULL DEFAULT 0,
        date_created TIMESTAMP DEFAULT CURRENT_TIMESTAMP(),
        PRIMARY KEY (code)
    ) ${TABLE_OPTS}`)
    const seeded = await q(`INSERT IGNORE INTO plans (code, name, description, price, period_days, max_products, max_staff, online_orders, online_payments, exports, sort) VALUES
        ('free', 'Free', 'For trying it out and small stalls', 0, 30, 100, 1, 1, 0, 0, 0),
        ('pro', 'Pro', 'Unlimited products and staff, online payments and Excel exports', 499, 30, NULL, NULL, 1, 1, 1, 1)`)
    if( seeded.affectedRows ) log(`added ${seeded.affectedRows} starting plan(s)`)

    const newPlanColumn = await addColumn('shops', 'plan_code', "VARCHAR(20) NOT NULL DEFAULT 'free' AFTER notify_email")
    if( newPlanColumn ) {
        // Existing shops keep every feature they already use
        const kept = await q(`UPDATE shops SET plan_code = 'pro'`)
        log(`kept ${kept.affectedRows} existing shop(s) on Pro with no expiry`)
    }
    await addColumn('shops', 'plan_expires', 'DATETIME NULL AFTER plan_code')
    await addColumn('shops', 'status', "ENUM('active', 'suspended') NOT NULL DEFAULT 'active' AFTER plan_expires")
    await addColumn('shops', 'suspended_reason', 'VARCHAR(255) NULL AFTER status')
    await addColumn('shops', 'suspended_at', 'DATETIME NULL AFTER suspended_reason')

    await addColumn('users', 'suspended_at', 'DATETIME NULL AFTER role')
    await addColumn('users', 'suspended_reason', 'VARCHAR(255) NULL AFTER suspended_at')
    await addColumn('users', 'last_login', 'DATETIME NULL AFTER suspended_reason')

    await q(`CREATE TABLE IF NOT EXISTS subscription_payments (
        ID BIGINT NOT NULL UNIQUE DEFAULT (UUID_SHORT()),
        shop_id VARCHAR(45) NOT NULL,
        user_id VARCHAR(45),
        plan_code VARCHAR(20) NOT NULL,
        amount DECIMAL(10,2) NOT NULL DEFAULT 0,
        days INT NOT NULL,
        method ENUM('paymongo', 'manual') NOT NULL,
        status ENUM('pending', 'paid', 'expired', 'failed') NOT NULL DEFAULT 'pending',
        paymongo_session_id VARCHAR(100),
        checkout_url VARCHAR(255),
        period_end DATETIME NULL,
        note VARCHAR(255),
        paid_at DATETIME NULL,
        date_created TIMESTAMP DEFAULT CURRENT_TIMESTAMP(),
        PRIMARY KEY (ID),
        KEY subscription_payments_shop (shop_id, date_created),
        UNIQUE KEY subscription_payments_session (paymongo_session_id),
        FOREIGN KEY (shop_id) REFERENCES shops (ID)
    ) ${TABLE_OPTS}`)
    await q(`CREATE TABLE IF NOT EXISTS admin_log (
        ID BIGINT NOT NULL UNIQUE DEFAULT (UUID_SHORT()),
        admin_id VARCHAR(45),
        action VARCHAR(50) NOT NULL,
        entity VARCHAR(30) NOT NULL,
        entity_id VARCHAR(45),
        summary VARCHAR(255) NOT NULL,
        date_created TIMESTAMP DEFAULT CURRENT_TIMESTAMP(),
        PRIMARY KEY (ID),
        KEY admin_log_date (date_created)
    ) ${TABLE_OPTS}`)
    log('plans, subscription_payments and admin_log tables ready')

    const admins = await q(`SELECT username FROM users WHERE role = 'admin'`)
    if( !admins.length ) console.log('\nNo platform admin yet. Make one with:  node install/make-admin.js <username>')

    await db.end()
    console.log('Phase 5 migration complete.')
}

main().catch(e => {
    console.error('Migration failed:', e.message)
    process.exit(1)
})
