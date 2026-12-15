/**
 * Customer accounts on a shop's page (no staff login). A customer signs in with a code sent to their email and gets:
 * saved details for checkout, their order history with "order again", their register receipts, and the stamp card.
 * Also the unsubscribe link in shop emails.
 */
const {query, withTransaction} = require("../core/db")
const {rateLimit} = require("../middleware/rateLimit")
const {effectivePlan} = require("../core/plans")
const {notify} = require("../core/mailer")
const {withItems} = require("../core/orders")
const {
    SALE_TOTAL, LOYALTY_COLUMNS, loyaltyFrom, availableRewards, upsertCustomer, cleanText, cleanBirthday, ymd, money, phoneKey,
} = require("../core/customers")
const {createSession, customerFromRequest, endSession, newCode, checkCode, CODE_MINUTES} = require("../core/customerAuth")

const TEN_MINUTES = 10 * 60 * 1000
const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/

/** The shop at this link, when it's taking online orders (same rule as the storefront) */
const shopBySlug = async (slug) => {
    if( typeof slug !== 'string' || slug.length > 60 ) return null
    const shop = (await query(
        `SELECT ID, name, slug, online_enabled, status, plan_code, plan_expires, ${LOYALTY_COLUMNS} FROM shops WHERE slug = ? LIMIT 1`, [slug]
    ) || [])[0]
    if( !shop || !Number(shop.online_enabled) || shop.status !== 'active' ) return null
    shop.plan = await effectivePlan(shop)
    if( !shop.plan.online_orders ) return null
    shop.loyalty = loyaltyFrom(shop, shop.plan)
    return shop
}

const readEmail = (value) => {
    const email = typeof value === 'string' ? value.trim().toLowerCase() : ''
    return email && email.length <= 100 && EMAIL.test(email) ? email : null
}

/** What the customer sees of the stamp card (nothing when it's off) */
const publicLoyalty = (loyalty) => loyalty.active ? {
    stamps_needed: loyalty.stamps_needed, stamp_min_spend: loyalty.stamp_min_spend, stamp_reward: loyalty.stamp_reward,
    birthday_reward: loyalty.birthday_reward || null, welcome_reward: loyalty.welcome_reward || null,
} : null

const account = async (shop, c) => {
    const [orderRows, receipts] = await Promise.all([
        query(`SELECT ID, number, token, status, fulfillment, total, date_created FROM orders
               WHERE shop_id = ? AND customer_id = ? AND (date_created >= ? OR customer_email = ?) ORDER BY date_created DESC LIMIT 30`,
            [shop.ID, c.ID, c.account_since, c.account_email]),
        query(`SELECT t.public_token, t.receipt_no, t.date_created, ${SALE_TOTAL} AS total FROM transactions t
               WHERE t.shop_id = ? AND t.customer_id = ? AND t.source = 'pos' AND t.date_created >= ? ORDER BY t.date_created DESC LIMIT 20`,
            [shop.ID, c.ID, c.account_since]),
    ])
    const orders = await withItems(orderRows || [])
    return {
        profile: {
            name: c.name, phone: c.phone, email: c.account_email, address: c.address || '', landmark: c.landmark || '',
            delivery_zone: c.delivery_zone || '', birthday: ymd(c.birthday), marketing_opt_in: !!Number(c.marketing_opt_in),
        },
        stamps: Number(c.stamps) || 0,
        loyalty: publicLoyalty(shop.loyalty),
        rewards: await availableRewards(c, shop.loyalty),
        orders: orders.map(o => ({
            number: o.number, token: o.token, status: o.status, fulfillment: o.fulfillment, total: money(o.total), date_created: o.date_created,
            items: o.items.map(i => ({ product_id: i.product_id, unit_id: i.unit_id, product_name: i.product_name, unit_name: i.unit_name, price: i.price, quantity: i.quantity, modifiers: i.modifiers, note: i.note })),
        })),
        receipts: (receipts || []).map(r => ({ token: r.public_token, receipt_no: r.receipt_no, total: money(r.total), date_created: r.date_created })),
    }
}

module.exports = [
    {
        /** Emails a sign-in code. The answer is the same whether or not the email is known. */
        method: "post",
        path: "/public/shops/:slug/account/code",
        callback: async (req, res) => {
            const shop = await shopBySlug(req.params.slug)
            if( !shop ) return res.status(404).json({ message: "This shop isn't taking online orders" })
            const email = readEmail(req.body && req.body.email)
            if( !email ) return res.status(400).json({ message: "Enter a valid email address" })
            const code = await newCode(shop.ID, email)
            notify({
                to: email,
                subject: `${code} is your ${shop.name} sign-in code`,
                heading: `Your sign-in code for ${shop.name}`,
                lines: [`Enter this code on ${shop.name}'s page: ${code}`, `It works for ${CODE_MINUTES} minutes. If you didn't ask for it, ignore this email.`],
            })
            res.json({ message: `We sent a 6-digit code to ${email}` })
        },
        middlewares: [rateLimit({ windowMs: TEN_MINUTES, max: 5, message: "Too many codes requested. Please wait a few minutes." })]
    },
    {
        /**
         * Signs in with the emailed code. A first-time customer is asked for their name and mobile number
         * (code 'needs_profile'; the code stays valid), then the account is made.
         */
        method: "post",
        path: "/public/shops/:slug/account/verify",
        callback: async (req, res) => {
            const shop = await shopBySlug(req.params.slug)
            if( !shop ) return res.status(404).json({ message: "This shop isn't taking online orders" })
            const b = req.body || {}
            const email = readEmail(b.email)
            if( !email ) return res.status(400).json({ message: "Enter a valid email address" })

            const check = await checkCode(shop.ID, email, b.code, false)
            if( check === 'expired' ) return res.status(400).json({ code: 'expired', message: "That code has expired. Ask for a new one." })
            if( check === 'wrong' ) return res.status(400).json({ message: "That code isn't right. Check the email and try again." })

            // 1. An account already made with this email; 2. a customer who gave this email at checkout
            let c = (await query(`SELECT * FROM customers WHERE shop_id = ? AND account_email = ? LIMIT 1`, [shop.ID, email]) || [])[0]
            let since = null
            if( !c ) {
                c = (await query(`SELECT * FROM customers WHERE shop_id = ? AND LOWER(email) = ? AND account_since IS NULL ORDER BY last_seen DESC LIMIT 1`, [shop.ID, email]) || [])[0]
                // Their orders were placed with this email, so all of them are theirs to see
                if( c ) since = c.first_seen
            }
            const birthday = cleanBirthday(b.birthday)
            if( birthday === null ) return res.status(400).json({ message: "Enter a valid birthday or leave it blank" })
            const optIn = b.marketing_opt_in === true

            if( !c ) {
                // New here: name and mobile number make (or claim) their customer record
                const name = cleanText(b.name, 100), phone = cleanText(b.phone, 40)
                if( !name || !phone ) return res.status(409).json({ code: 'needs_profile', message: "Tell us your name and mobile number to finish" })
                if( !/^[0-9+()\-\s]{7,40}$/.test(phone) || !phoneKey(phone) ) return res.status(400).json({ message: "Enter a valid mobile number" })
                const byPhone = (await query(`SELECT * FROM customers WHERE shop_id = ? AND phone_key = ? LIMIT 1`, [shop.ID, phoneKey(phone)]) || [])[0]
                if( byPhone && byPhone.account_since )
                    return res.status(400).json({ message: "This mobile number already has an account at this shop. Sign in with the email used for it, or ask the shop for help." })
                const id = byPhone ? byPhone.ID : await withTransaction(q => upsertCustomer(q, shop.ID, { name, phone, email }))
                if( byPhone ) await query(`UPDATE customers SET name = ? WHERE ID = ?`, [name, byPhone.ID])
                c = (await query(`SELECT * FROM customers WHERE ID = ?`, [id]) || [])[0]
                // Orders that number placed before today show only if they were placed with this email
                since = new Date()
            }

            await checkCode(shop.ID, email, b.code, true)
            await query(
                `UPDATE customers SET account_email = ?, email = COALESCE(email, ?), account_since = COALESCE(account_since, ?),
                    birthday = COALESCE(birthday, ?), marketing_opt_in = GREATEST(marketing_opt_in, ?) WHERE ID = ?`,
                [email, email, since, birthday || null, optIn ? 1 : 0, c.ID]
            )
            const token = await createSession(c.ID)
            const fresh = (await query(`SELECT * FROM customers WHERE ID = ?`, [c.ID]) || [])[0]
            res.json({ message: `Welcome, ${fresh.name.split(' ')[0]}!`, token, account: await account(shop, fresh) })
        },
        middlewares: [rateLimit({ windowMs: TEN_MINUTES, max: 15, message: "Too many tries. Please wait a few minutes." })]
    },
    {
        method: "get",
        path: "/public/shops/:slug/account",
        callback: async (req, res) => {
            const shop = await shopBySlug(req.params.slug)
            if( !shop ) return res.status(404).json({ message: "This shop isn't taking online orders" })
            const c = await customerFromRequest(req, shop.ID)
            if( !c ) return res.status(401).json({ code: 'signed_out', message: "Please sign in again" })
            res.json(await account(shop, c))
        },
        middlewares: [rateLimit({ windowMs: 60 * 1000, max: 60 })]
    },
    {
        method: "put",
        path: "/public/shops/:slug/account",
        callback: async (req, res) => {
            const shop = await shopBySlug(req.params.slug)
            if( !shop ) return res.status(404).json({ message: "This shop isn't taking online orders" })
            const c = await customerFromRequest(req, shop.ID)
            if( !c ) return res.status(401).json({ code: 'signed_out', message: "Please sign in again" })
            const b = req.body || {}
            const values = {}
            if( b.name !== undefined ) {
                const name = cleanText(b.name, 100)
                if( !name ) return res.status(400).json({ message: "Enter your name" })
                values.name = name
            }
            if( b.phone !== undefined ) {
                const phone = cleanText(b.phone, 40)
                if( !phone || !/^[0-9+()\-\s]{7,40}$/.test(phone) || !phoneKey(phone) ) return res.status(400).json({ message: "Enter a valid mobile number" })
                const clash = (await query(`SELECT ID FROM customers WHERE shop_id = ? AND phone_key = ? AND ID <> ?`, [shop.ID, phoneKey(phone), c.ID]) || [])[0]
                if( clash ) return res.status(400).json({ message: "That mobile number is already on another customer at this shop. Ask the shop to merge them." })
                values.phone = phone; values.phone_key = phoneKey(phone)
            }
            for( const field of ['address', 'landmark', 'delivery_zone'] ) {
                if( b[field] === undefined ) continue
                const v = cleanText(b[field], field === 'delivery_zone' ? 100 : 255)
                if( v === null ) return res.status(400).json({ message: "That's too long" })
                values[field] = v || null
            }
            if( b.birthday !== undefined && b.birthday !== ymd(c.birthday) ) {
                // Set once, so the birthday reward can't be moved around; the shop can correct it
                if( c.birthday ) return res.status(400).json({ message: "Your birthday is already saved. Ask the shop if it needs fixing." })
                const birthday = cleanBirthday(b.birthday)
                if( birthday === null ) return res.status(400).json({ message: "Enter a valid birthday" })
                if( birthday ) values.birthday = birthday
            }
            if( b.marketing_opt_in !== undefined ) values.marketing_opt_in = b.marketing_opt_in === true ? 1 : 0
            const keys = Object.keys(values)
            if( keys.length ) await query(`UPDATE customers SET ${keys.map(k => `${k} = ?`).join(', ')} WHERE ID = ?`, [...keys.map(k => values[k]), c.ID])
            const fresh = (await query(`SELECT * FROM customers WHERE ID = ?`, [c.ID]) || [])[0]
            res.json({ message: "Saved", account: await account(shop, fresh) })
        },
        middlewares: [rateLimit({ windowMs: TEN_MINUTES, max: 30 })]
    },
    {
        method: "post",
        path: "/public/shops/:slug/account/logout",
        callback: async (req, res) => {
            await endSession(req)
            res.json({ message: "Signed out" })
        }
    },
    {
        method: "get",
        path: "/public/unsubscribe/:token",
        callback: async (req, res) => {
            if( !/^[a-f0-9]{40}$/.test(req.params.token) ) return res.status(404).json({ message: "This link isn't valid" })
            const row = (await query(`SELECT c.marketing_opt_in, s.name AS shop FROM customers c INNER JOIN shops s ON s.ID = c.shop_id WHERE c.unsub_token = ? LIMIT 1`, [req.params.token]) || [])[0]
            if( !row ) return res.status(404).json({ message: "This link isn't valid" })
            res.json({ shop: row.shop, subscribed: !!Number(row.marketing_opt_in) })
        },
        middlewares: [rateLimit({ windowMs: 60 * 1000, max: 30 })]
    },
    {
        method: "post",
        path: "/public/unsubscribe/:token",
        callback: async (req, res) => {
            if( !/^[a-f0-9]{40}$/.test(req.params.token) ) return res.status(404).json({ message: "This link isn't valid" })
            const subscribe = !!(req.body && req.body.subscribe === true)
            const result = await query(`UPDATE customers SET marketing_opt_in = ? WHERE unsub_token = ?`, [subscribe ? 1 : 0, req.params.token])
            if( !result || !result.affectedRows ) return res.status(404).json({ message: "This link isn't valid" })
            res.json({ subscribed: subscribe, message: subscribe ? "You'll get offers again" : "You won't get offer emails any more" })
        },
        middlewares: [rateLimit({ windowMs: 60 * 1000, max: 20 })]
    },
]
