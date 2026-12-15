/**
 * The shop's customer list, its stamp card settings and its customer emails.
 * Every member can look customers up and add them at the register, and redeem rewards there.
 * Owners and managers see the full list, edit customers and change settings; only owners delete one.
 */
const {verifyAuth} = require("../middleware/user")
const {resolveShop, requireShopRole} = require("../middleware/shop")
const {requireFeature} = require("../core/plans")
const {query, withTransaction} = require("../core/db")
const {audit} = require("../core/audit")
const {withModifiers} = require("../core/modifiers")
const {
    SALE_TOTAL, LOYALTY_COLUMNS, loyaltyForShop, availableRewards, upsertCustomer, statsFor,
    cleanText, cleanTags, tagList, cleanBirthday, ymd, money, phoneKey,
} = require("../core/customers")
const {sendCampaign, audienceWhere, MAX_RECIPIENTS} = require("../core/campaigns")

const MEMBER = [verifyAuth, resolveShop]
const MANAGE = [verifyAuth, resolveShop, requireShopRole('owner', 'manager')]
const SORTS = {
    recent: 'last_seen IS NULL, last_seen DESC',
    spent: 'spent DESC',
    orders: 'orders DESC',
    name: 'c.name ASC',
    new: 'c.date_created DESC',
}

/** What the register and the list show for a customer */
const summary = (c, stats) => ({
    ID: String(c.ID),
    name: c.name,
    phone: c.phone,
    email: c.email || null,
    tags: tagList(c.tags),
    stamps: Number(c.stamps) || 0,
    birthday: ymd(c.birthday),
    has_account: !!c.account_since,
    marketing_opt_in: !!Number(c.marketing_opt_in),
    orders: stats ? stats.orders : Number(c.orders) || 0,
    spent: stats ? stats.spent : money(c.spent),
    last_seen: c.last_seen || null,
    date_created: c.date_created,
})

const loadCustomer = async (shop_id, id) => {
    if( !/^\d{1,20}$/.test(String(id)) ) return null
    return (await query(`SELECT * FROM customers WHERE ID = ? AND shop_id = ? LIMIT 1`, [id, shop_id]) || [])[0] || null
}

/** Reads the editable fields. Returns { values } or { error } */
const readCustomer = (body, partial = false) => {
    const values = {}
    const name = cleanText(body.name, 100)
    if( !partial || body.name !== undefined ) {
        if( !name ) return { error: "Enter the customer's name" }
        values.name = name
    }
    if( !partial || body.phone !== undefined ) {
        const phone = cleanText(body.phone, 40)
        if( !phone || !/^[0-9+()\-\s]{7,40}$/.test(phone) || !phoneKey(phone) ) return { error: "Enter a valid mobile number" }
        values.phone = phone
    }
    for( const [field, max, label] of [['email', 100, 'Email'], ['address', 255, 'Address'], ['landmark', 255, 'Landmark'], ['note', 500, 'Note']] ) {
        if( body[field] === undefined ) continue
        const v = cleanText(body[field], max)
        if( v === null ) return { error: `${label} is too long` }
        if( field === 'email' && v && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(v) ) return { error: "Enter a valid email or leave it blank" }
        values[field] = v || null
    }
    if( body.birthday !== undefined ) {
        const b = cleanBirthday(body.birthday)
        if( b === null ) return { error: "Enter a valid birthday" }
        values.birthday = b || null
    }
    if( body.tags !== undefined ) values.tags = cleanTags(body.tags).join(', ') || null
    return { values }
}

module.exports = [
    {
        /** Register: find a customer by name or mobile number (a few matches, with their stamps and rewards) */
        method: "get",
        path: "/customers/lookup",
        callback: async (req, res) => {
            const term = String(req.query.q || '').trim().slice(0, 60)
            if( term.length < 2 ) return res.json({ customers: [], loyalty: await loyaltyForShop(req.shop.ID) })
            const digits = term.replace(/\D/g, '')
            const rows = await query(
                `SELECT * FROM customers WHERE shop_id = ? AND (name LIKE ? ${digits.length >= 3 ? 'OR phone_key LIKE ?' : ''})
                 ORDER BY last_seen IS NULL, last_seen DESC LIMIT 8`,
                [req.shop.ID, `%${term}%`, ...(digits.length >= 3 ? [`%${phoneKey(digits) || digits}%`] : [])]
            ) || []
            const loyalty = await loyaltyForShop(req.shop.ID)
            const stats = await statsFor(req.shop.ID, rows.map(r => r.ID))
            const customers = []
            for( const c of rows ) customers.push({ ...summary(c, stats.get(String(c.ID))), rewards: await availableRewards(c, loyalty) })
            res.json({ customers, loyalty })
        },
        middlewares: MEMBER
    },
    {
        /** Register (any member) and the customer list: add a customer. An existing mobile number returns that customer. */
        method: "post",
        path: "/customers",
        callback: async (req, res) => {
            const {values, error} = readCustomer(req.body || {})
            if( error ) return res.status(400).json({ message: error })
            const existing = (await query(`SELECT * FROM customers WHERE shop_id = ? AND phone_key = ?`, [req.shop.ID, phoneKey(values.phone)]) || [])[0]
            if( existing ) {
                const loyalty = await loyaltyForShop(req.shop.ID)
                return res.json({ message: `${existing.name} is already a customer`, existing: true,
                    customer: { ...summary(existing, (await statsFor(req.shop.ID, [existing.ID])).get(String(existing.ID))), rewards: await availableRewards(existing, loyalty) } })
            }
            const id = await withTransaction(async (q) => {
                const id = await upsertCustomer(q, req.shop.ID, values)
                const extra = ['note', 'birthday', 'tags'].filter(k => values[k] !== undefined)
                if( extra.length ) await q(`UPDATE customers SET ${extra.map(k => `${k} = ?`).join(', ')} WHERE ID = ?`, [...extra.map(k => values[k]), id])
                // Added by staff, not seen buying yet
                await q(`UPDATE customers SET last_seen = NULL WHERE ID = ?`, [id])
                return id
            })
            const customer = await loadCustomer(req.shop.ID, id)
            audit(req, 'customer.created', 'customer', id, `Added customer ${customer.name}`)
            res.status(201).json({ message: "Customer added", customer: { ...summary(customer, null), rewards: [] } })
        },
        middlewares: MEMBER
    },
    {
        /** The customer list: search, filters and sorting, 50 at a time */
        method: "get",
        path: "/customers",
        callback: async (req, res) => {
            const where = ['c.shop_id = ?'], params = [req.shop.ID]
            const term = String(req.query.q || '').trim().slice(0, 60)
            if( term ) {
                const digits = term.replace(/\D/g, '')
                where.push(`(c.name LIKE ? OR c.email LIKE ?${digits.length >= 3 ? ' OR c.phone_key LIKE ?' : ''})`)
                params.push(`%${term}%`, `%${term}%`, ...(digits.length >= 3 ? [`%${phoneKey(digits) || digits}%`] : []))
            }
            const inactive = Number(req.query.inactive)
            if( [30, 60, 90, 180].includes(inactive) ) { where.push('c.last_seen < NOW() - INTERVAL ? DAY'); params.push(inactive) }
            const tag = String(req.query.tag || '').trim().slice(0, 30)
            if( tag ) { where.push(`CONCAT(', ', COALESCE(c.tags, ''), ',') LIKE ?`); params.push(`%, ${tag},%`) }
            if( req.query.filter === 'accounts' ) where.push('c.account_since IS NOT NULL')
            if( req.query.filter === 'email' ) where.push('c.marketing_opt_in = 1 AND c.email IS NOT NULL')
            if( req.query.filter === 'birthday' ) where.push('MONTH(c.birthday) = MONTH(CURRENT_DATE())')
            if( req.query.filter === 'rewards' ) where.push('c.stamps >= (SELECT stamps_needed FROM shops WHERE ID = c.shop_id)')
            const sort = SORTS[req.query.sort] || SORTS.recent
            const limit = 50, offset = Math.max(0, Math.min(100000, Number(req.query.offset) || 0))

            const rows = await query(
                `SELECT c.*, COALESCE(s.orders, 0) AS orders, COALESCE(s.spent, 0) AS spent FROM customers c
                 LEFT JOIN (SELECT t.customer_id, COUNT(*) AS orders, SUM(${SALE_TOTAL}) AS spent FROM transactions t
                            WHERE t.shop_id = ? AND t.customer_id IS NOT NULL GROUP BY t.customer_id) s ON s.customer_id = c.ID
                 WHERE ${where.join(' AND ')} ORDER BY ${sort}, c.ID DESC LIMIT ${limit + 1} OFFSET ${offset}`,
                [req.shop.ID, ...params]
            )
            if( !rows ) return res.status(500).json({ message: "Could not load customers" })
            const totals = (await query(
                `SELECT COUNT(*) AS customers, SUM(account_since IS NOT NULL) AS accounts, SUM(marketing_opt_in = 1 AND email IS NOT NULL) AS emailable,
                        SUM(date_created >= NOW() - INTERVAL 30 DAY) AS new_30
                 FROM customers WHERE shop_id = ?`, [req.shop.ID]) || [])[0] || {}
            const tags = new Set()
            for( const r of await query(`SELECT DISTINCT tags FROM customers WHERE shop_id = ? AND tags IS NOT NULL LIMIT 500`, [req.shop.ID]) || [] )
                tagList(r.tags).forEach(t => tags.add(t))
            res.json({
                customers: rows.slice(0, limit).map(c => summary(c)),
                has_more: rows.length > limit,
                totals: { customers: Number(totals.customers) || 0, accounts: Number(totals.accounts) || 0, emailable: Number(totals.emailable) || 0, new_30: Number(totals.new_30) || 0 },
                tags: [...tags].sort((a, b) => a.localeCompare(b)),
            })
        },
        middlewares: MANAGE
    },
    {
        /** One customer: details, figures, usual items, history and stamp card */
        method: "get",
        path: "/customers/:id",
        callback: async (req, res) => {
            const c = await loadCustomer(req.shop.ID, req.params.id)
            if( !c ) return res.status(404).json({ message: "Customer not found" })
            const loyalty = await loyaltyForShop(req.shop.ID)
            const stats = (await statsFor(req.shop.ID, [c.ID])).get(String(c.ID)) || { orders: 0, spent: 0, first: null, last: null }
            const [top, sales, orders, events] = await Promise.all([
                query(`SELECT ti.product_name, SUM(ti.quantity) AS quantity, COUNT(DISTINCT t.ID) AS times FROM transactions t
                       INNER JOIN transaction_items ti ON ti.transaction_id = t.ID
                       WHERE t.shop_id = ? AND t.customer_id = ? GROUP BY ti.product_name ORDER BY times DESC, quantity DESC LIMIT 5`, [req.shop.ID, c.ID]),
                query(`SELECT t.ID, t.receipt_no, t.source, t.date_created, ${SALE_TOTAL} AS total,
                              (SELECT COUNT(*) FROM transaction_items ti WHERE ti.transaction_id = t.ID) AS line_count
                       FROM transactions t WHERE t.shop_id = ? AND t.customer_id = ? ORDER BY t.date_created DESC LIMIT 50`, [req.shop.ID, c.ID]),
                query(`SELECT ID, number, status, fulfillment, total, date_created FROM orders
                       WHERE shop_id = ? AND customer_id = ? AND status <> 'completed' ORDER BY date_created DESC LIMIT 20`, [req.shop.ID, c.ID]),
                query(`SELECT e.ID, e.type, e.stamps, e.reward, e.note, e.date_created, CONCAT_WS(' ', u.first_name, u.last_name) AS user_name FROM loyalty_events e
                       LEFT JOIN users u ON u.ID = e.user_id WHERE e.customer_id = ? AND e.shop_id = ? ORDER BY e.date_created DESC LIMIT 50`, [c.ID, req.shop.ID]),
            ])
            res.json({
                customer: {
                    ...summary(c, stats),
                    address: c.address || null, landmark: c.landmark || null, delivery_zone: c.delivery_zone || null, note: c.note || null,
                    first_seen: c.first_seen, average: stats.orders ? money(stats.spent / stats.orders) : 0,
                    account_email: c.account_email || null,
                },
                top_items: (top || []).map(r => ({ name: r.product_name, quantity: Number(r.quantity), times: Number(r.times) })),
                sales: (sales || []).map(s => ({ ID: s.ID, receipt_no: s.receipt_no, source: s.source, date_created: s.date_created, total: money(s.total), lines: Number(s.line_count) })),
                open_orders: (orders || []).map(o => ({ ...o, total: money(o.total) })),
                events: events || [],
                rewards: await availableRewards(c, loyalty),
                loyalty,
            })
        },
        middlewares: MANAGE
    },
    {
        method: "put",
        path: "/customers/:id",
        callback: async (req, res) => {
            const c = await loadCustomer(req.shop.ID, req.params.id)
            if( !c ) return res.status(404).json({ message: "Customer not found" })
            const {values, error} = readCustomer(req.body || {}, true)
            if( error ) return res.status(400).json({ message: error })
            if( values.phone ) {
                const key = phoneKey(values.phone)
                const clash = (await query(`SELECT ID, name FROM customers WHERE shop_id = ? AND phone_key = ? AND ID <> ?`, [req.shop.ID, key, c.ID]) || [])[0]
                if( clash ) return res.status(400).json({ message: `${clash.name} already has that mobile number` })
                values.phone_key = key
            }
            const keys = Object.keys(values)
            if( keys.length ) await query(`UPDATE customers SET ${keys.map(k => `${k} = ?`).join(', ')} WHERE ID = ? AND shop_id = ?`, [...keys.map(k => values[k]), c.ID, req.shop.ID])
            audit(req, 'customer.updated', 'customer', c.ID, `Updated customer ${values.name || c.name}`)
            res.json({ message: "Customer saved" })
        },
        middlewares: MANAGE
    },
    {
        /**
         * Removes a customer for good (e.g. they asked the shop to delete their data). Their sales stay in the books,
         * no longer linked to them. Orders keep the name and number typed at checkout.
         */
        method: "delete",
        path: "/customers/:id",
        callback: async (req, res) => {
            const c = await loadCustomer(req.shop.ID, req.params.id)
            if( !c ) return res.status(404).json({ message: "Customer not found" })
            await withTransaction(async (q) => {
                await q(`UPDATE transactions SET customer_id = NULL WHERE shop_id = ? AND customer_id = ?`, [req.shop.ID, c.ID])
                await q(`UPDATE orders SET customer_id = NULL WHERE shop_id = ? AND customer_id = ?`, [req.shop.ID, c.ID])
                await q(`DELETE FROM loyalty_events WHERE customer_id = ?`, [c.ID])
                await q(`DELETE FROM customer_sessions WHERE customer_id = ?`, [c.ID])
                await q(`DELETE FROM customers WHERE ID = ?`, [c.ID])
            })
            audit(req, 'customer.deleted', 'customer', c.ID, `Deleted customer ${c.name}`)
            res.json({ message: `${c.name} was removed from your customers` })
        },
        middlewares: [verifyAuth, resolveShop, requireShopRole('owner')]
    },
    {
        /** Gives a customer a reward: their stamp card, birthday or welcome reward */
        method: "post",
        path: "/customers/:id/redeem",
        callback: async (req, res) => {
            const c = await loadCustomer(req.shop.ID, req.params.id)
            if( !c ) return res.status(404).json({ message: "Customer not found" })
            const loyalty = await loyaltyForShop(req.shop.ID)
            const type = req.body && req.body.type
            const reward = (await availableRewards(c, loyalty)).find(r => r.type === type)
            if( !reward ) return res.status(400).json({ message: "That reward isn't available for this customer right now" })
            const ok = await withTransaction(async (q) => {
                if( type === 'stamps' ) {
                    const result = await q(`UPDATE customers SET stamps = stamps - ? WHERE ID = ? AND stamps >= ?`, [loyalty.stamps_needed, c.ID, loyalty.stamps_needed])
                    if( !result.affectedRows ) return false
                }
                await q(`INSERT INTO loyalty_events (shop_id, customer_id, type, stamps, reward, user_id) VALUES (?, ?, ?, ?, ?, ?)`,
                    [req.shop.ID, c.ID, type, type === 'stamps' ? -loyalty.stamps_needed : 0, reward.reward, req.user.ID])
                return true
            })
            if( !ok ) return res.status(409).json({ message: "This reward was just given. Refresh and try again." })
            audit(req, 'customer.reward', 'customer', c.ID, `Gave ${c.name} a reward: ${reward.reward}`)
            const fresh = await loadCustomer(req.shop.ID, c.ID)
            res.json({ message: `Give ${c.name}: ${reward.reward}`, stamps: Number(fresh.stamps), rewards: await availableRewards(fresh, loyalty) })
        },
        middlewares: [...MEMBER, requireFeature('loyalty')]
    },
    {
        /** Corrects a stamp card by hand (e.g. a stamp missed at the register) */
        method: "post",
        path: "/customers/:id/stamps",
        callback: async (req, res) => {
            const c = await loadCustomer(req.shop.ID, req.params.id)
            if( !c ) return res.status(404).json({ message: "Customer not found" })
            const change = Number(req.body && req.body.stamps)
            if( !Number.isInteger(change) || !change || Math.abs(change) > 100 ) return res.status(400).json({ message: "Add or remove 1 to 100 stamps" })
            if( Number(c.stamps) + change < 0 ) return res.status(400).json({ message: `${c.name} only has ${c.stamps} stamps` })
            const note = cleanText(req.body.note, 255)
            await withTransaction(async (q) => {
                await q(`UPDATE customers SET stamps = stamps + ? WHERE ID = ?`, [change, c.ID])
                await q(`INSERT INTO loyalty_events (shop_id, customer_id, type, stamps, user_id, note) VALUES (?, ?, 'adjust', ?, ?, ?)`,
                    [req.shop.ID, c.ID, change, req.user.ID, note || null])
            })
            audit(req, 'customer.stamps', 'customer', c.ID, `${change > 0 ? 'Added' : 'Removed'} ${Math.abs(change)} stamp${Math.abs(change) === 1 ? '' : 's'} for ${c.name}`)
            res.json({ message: "Stamp card updated", stamps: Number(c.stamps) + change })
        },
        middlewares: [...MANAGE, requireFeature('loyalty')]
    },
    {
        method: "get",
        path: "/loyalty",
        callback: async (req, res) => {
            const loyalty = await loyaltyForShop(req.shop.ID)
            const stats = (await query(
                `SELECT SUM(type = 'earn') AS stamps_given, SUM(type IN ('stamps', 'birthday', 'welcome')) AS rewards_given
                 FROM loyalty_events WHERE shop_id = ? AND date_created >= NOW() - INTERVAL 30 DAY`, [req.shop.ID]) || [])[0] || {}
            res.json({ ...loyalty, stamps_given_30: Number(stats.stamps_given) || 0, rewards_given_30: Number(stats.rewards_given) || 0 })
        },
        middlewares: MEMBER
    },
    {
        method: "put",
        path: "/loyalty",
        callback: async (req, res) => {
            const b = req.body || {}
            const needed = Number(b.stamps_needed)
            if( !Number.isInteger(needed) || needed < 2 || needed > 50 ) return res.status(400).json({ message: "Stamps for a reward must be 2 to 50" })
            const min = Number(b.stamp_min_spend || 0)
            if( !Number.isFinite(min) || min < 0 || min > 100000 ) return res.status(400).json({ message: "Minimum spend must be 0 or more" })
            const reward = cleanText(b.stamp_reward, 100), birthday = cleanText(b.birthday_reward, 100), welcome = cleanText(b.welcome_reward, 100)
            if( reward === null || birthday === null || welcome === null ) return res.status(400).json({ message: "Rewards can be up to 100 characters" })
            const enabled = b.enabled === true || b.enabled === 1
            if( enabled && !reward ) return res.status(400).json({ message: "Say what the stamp card reward is, e.g. Free drink" })
            await query(`UPDATE shops SET loyalty_enabled = ?, stamps_needed = ?, stamp_min_spend = ?, stamp_reward = ?, birthday_reward = ?, welcome_reward = ? WHERE ID = ?`,
                [enabled ? 1 : 0, needed, money(min), reward || null, birthday || null, welcome || null, req.shop.ID])
            audit(req, 'shop.loyalty', 'shop', req.shop.ID, `${enabled ? 'Updated' : 'Turned off'} the stamp card${enabled ? `: ${needed} stamps for ${reward}` : ''}`)
            res.json({ message: enabled ? "Stamp card saved" : "Stamp card turned off", loyalty: await loyaltyForShop(req.shop.ID) })
        },
        middlewares: [...MANAGE, requireFeature('loyalty')]
    },
    {
        method: "get",
        path: "/campaigns",
        callback: async (req, res) => {
            const rows = await query(
                `SELECT c.ID, c.subject, c.audience, c.recipients, c.sent, c.status, c.date_created, CONCAT_WS(' ', u.first_name, u.last_name) AS user_name FROM campaigns c
                 LEFT JOIN users u ON u.ID = c.user_id WHERE c.shop_id = ? ORDER BY c.date_created DESC LIMIT 50`, [req.shop.ID]) || []
            res.json(rows.map(r => ({ ...r, ID: String(r.ID) })))
        },
        middlewares: MANAGE
    },
    {
        /** How many customers an email would reach (opted in, with an email address) */
        method: "post",
        path: "/campaigns/audience",
        callback: async (req, res) => {
            const aud = audienceWhere(req.shop.ID, req.body && req.body.audience)
            if( aud.error ) return res.status(400).json({ message: aud.error })
            const row = (await query(`SELECT COUNT(*) AS n FROM customers c WHERE ${aud.where}`, aud.params) || [])[0]
            res.json({ count: Number(row && row.n) || 0, max: MAX_RECIPIENTS })
        },
        middlewares: [...MANAGE, requireFeature('loyalty')]
    },
    {
        method: "post",
        path: "/campaigns",
        callback: async (req, res) => {
            const b = req.body || {}
            const subject = cleanText(b.subject, 150)
            const body = typeof b.body === 'string' ? b.body.trim() : ''
            if( !subject ) return res.status(400).json({ message: "Add a subject" })
            if( !body || body.length > 3000 ) return res.status(400).json({ message: "Write a message of up to 3,000 characters" })
            const aud = audienceWhere(req.shop.ID, b.audience)
            if( aud.error ) return res.status(400).json({ message: aud.error })
            // A few a day at most, so customers aren't flooded
            const today = (await query(`SELECT COUNT(*) AS n FROM campaigns WHERE shop_id = ? AND date_created >= NOW() - INTERVAL 1 DAY`, [req.shop.ID]) || [])[0]
            if( Number(today && today.n) >= 3 ) return res.status(429).json({ message: "You can send up to 3 emails a day. Try again tomorrow." })
            const result = await sendCampaign(req, { subject, body, audience: aud })
            if( result.error ) return res.status(400).json({ message: result.error })
            audit(req, 'customer.campaign', 'customer', null, `Emailed ${result.recipients} customers: ${subject}`)
            res.status(201).json({ message: `Sending to ${result.recipients} customer${result.recipients === 1 ? '' : 's'}`, recipients: result.recipients })
        },
        middlewares: [...MANAGE, requireFeature('loyalty')]
    },
]
