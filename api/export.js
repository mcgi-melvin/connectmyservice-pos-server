/**
 * Excel exports for owners and managers. The products sheet uses the same columns as the
 * import, so it can be edited and imported back.
 */
const xlsx = require("node-xlsx").default
const {modifiersLabel, parseModifiers} = require("../core/modifiers")
const {verifyAuth} = require("../middleware/user")
const {resolveShop, requireShopRole} = require("../middleware/shop")
const {query} = require("../core/db")
const {audit} = require("../core/audit")
const {unitsForShop} = require("../core/units")
const {SALE_TOTAL} = require("../core/customers")

const {requireFeature} = require("../core/plans")
const MANAGE = [verifyAuth, resolveShop, requireShopRole('owner', 'manager'), requireFeature('exports')]
const DAY = 24 * 60 * 60 * 1000
const MAX_RANGE_DAYS = 366

const pad = (n) => String(n).padStart(2, '0')
const ymd = (d) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`
const parseDate = (value) => {
    if( typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value) ) return null
    const date = new Date(`${value}T00:00:00`)
    return isNaN(date) ? null : date
}

/** Reads ?from&to (inclusive, defaults to the last 30 days). Returns { from, to, start, end } or { error } */
const readRange = (req) => {
    const today = new Date(); today.setHours(0, 0, 0, 0)
    const to = parseDate(req.query.to) || today
    const from = parseDate(req.query.from) || new Date(to.getTime() - 29 * DAY)
    if( from > to ) return { error: "'from' must be before 'to'" }
    if( (to - from) / DAY > MAX_RANGE_DAYS ) return { error: `Pick a range of up to ${MAX_RANGE_DAYS} days` }
    return { from: ymd(from), to: ymd(to), start: `${ymd(from)} 00:00:00`, end: `${ymd(new Date(to.getTime() + DAY))} 00:00:00` }
}

const money = (n) => Math.round(Number(n || 0) * 100) / 100

const send = (res, filename, sheets) => {
    const buffer = xlsx.build(sheets.map(s => ({ name: s.name, data: s.data, options: { '!cols': s.cols } })))
    res.set({
        'Content-Type': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
        'Content-Disposition': `attachment; filename="${filename}"`,
        'Access-Control-Expose-Headers': 'Content-Disposition',
    })
    res.send(buffer)
}

const fileSlug = (req) => (req.shop.slug || 'shop').replace(/[^a-z0-9-]/g, '')

const ORDER_TYPES = { dine_in: 'Dine-in', takeout: 'Takeout', delivery: 'Delivery' }
/** Items less senior/PWD discount and VAT exemption, plus service charge */
const saleTotal = (r) => Number(r.total) - Number(r.vat_exempt) - Number(r.discount) + Number(r.service_charge)
const holdersText = (value) => {
    if( typeof value === 'string' ) { try { value = JSON.parse(value) } catch (_) { value = null } }
    return Array.isArray(value) ? value.map(h => `${h.kind === 'pwd' ? 'PWD' : 'SC'} ${h.name} (${h.id_no})`).join('; ') : ''
}

module.exports = [
    {
        method: "get",
        path: "/export/sales",
        callback: async (req, res) => {
            const range = readRange(req)
            if( range.error ) return res.status(400).json({ message: range.error })
            const receipts = await query(
                `SELECT t.ID, t.receipt_no, DATE_FORMAT(t.date_created, '%Y-%m-%d %H:%i') AS date, t.source, t.amount_paid, t.order_type, t.table_no, t.service_charge, t.vat_exempt, t.discount, t.discount_holders,
                        CONCAT_WS(' ', u.first_name, u.last_name) AS cashier,
                        COALESCE(SUM(i.quantity), 0) AS items, COALESCE(SUM(i.price * i.quantity), 0) AS total
                 FROM transactions t LEFT JOIN transaction_items i ON i.transaction_id = t.ID LEFT JOIN users u ON u.ID = t.user_id
                 WHERE t.shop_id = ? AND t.date_created >= ? AND t.date_created < ?
                 GROUP BY t.ID ORDER BY t.date_created ASC`,
                [req.shop.ID, range.start, range.end]
            )
            const items = await query(
                `SELECT t.receipt_no, DATE_FORMAT(t.date_created, '%Y-%m-%d %H:%i') AS date, i.product_name, i.unit_name, i.modifiers, i.note, i.quantity, i.price, i.cost
                 FROM transactions t INNER JOIN transaction_items i ON i.transaction_id = t.ID
                 WHERE t.shop_id = ? AND t.date_created >= ? AND t.date_created < ?
                 ORDER BY t.date_created ASC`,
                [req.shop.ID, range.start, range.end]
            )
            if( !receipts || !items ) return res.status(500).json({ message: "Could not build the export" })

            audit(req, 'export.sales', 'export', null, `Exported sales ${range.from} to ${range.to}`)
            send(res, `${fileSlug(req)}-sales-${range.from}-to-${range.to}.xlsx`, [
                {
                    name: 'Receipts',
                    cols: [{ wch: 10 }, { wch: 17 }, { wch: 9 }, { wch: 20 }, { wch: 10 }, { wch: 7 }, { wch: 7 }, { wch: 12 }, { wch: 12 }, { wch: 12 }, { wch: 40 }, { wch: 14 }, { wch: 12 }, { wch: 14 }, { wch: 10 }],
                    data: [
                        ['Receipt #', 'Date', 'Source', 'Cashier', 'Order type', 'Table', 'Items', 'Subtotal', 'VAT exempt', 'SC/PWD discount', 'Senior / PWD', 'Service charge', 'Total', 'Cash received', 'Change'],
                        ...receipts.map(r => [r.receipt_no, r.date, r.source === 'online' ? 'Online' : 'In store', r.cashier || '',
                            ORDER_TYPES[r.order_type] || '', r.table_no || '', Number(r.items), money(r.total), money(r.vat_exempt), money(r.discount), holdersText(r.discount_holders), money(r.service_charge),
                            money(saleTotal(r)), money(r.amount_paid), money(r.amount_paid - saleTotal(r))]),
                    ]
                },
                {
                    name: 'Items sold',
                    cols: [{ wch: 10 }, { wch: 17 }, { wch: 40 }, { wch: 10 }, { wch: 30 }, { wch: 8 }, { wch: 10 }, { wch: 12 }, { wch: 10 }, { wch: 12 }],
                    data: [
                        ['Receipt #', 'Date', 'Product', 'Unit', 'Add-ons', 'Qty', 'Price', 'Amount', 'Cost', 'Profit'],
                        ...items.map(i => {
                            const amount = money(i.price * i.quantity)
                            const cost = i.cost === null ? null : money(i.cost * i.quantity)
                            return [i.receipt_no, i.date, i.product_name, i.unit_name || '', modifiersLabel(parseModifiers(i.modifiers), i.note), Number(i.quantity), money(i.price), amount,
                                cost === null ? '' : cost, cost === null ? '' : money(amount - cost)]
                        }),
                    ]
                },
            ])
        },
        middlewares: MANAGE
    },
    {
        method: "get",
        path: "/export/products",
        callback: async (req, res) => {
            const rows = await query(
                `SELECT p.ID, p.barcode, p.name, c.name AS category, p.archived, p.track_stock, p.stock, p.low_stock_threshold, p.base_unit, p.cost, p.description, p.calories
                 FROM products p LEFT JOIN product_categories c ON c.ID = p.category_id
                 WHERE p.shop_id = ? ORDER BY p.archived ASC, p.name ASC`,
                [req.shop.ID]
            )
            if( !rows ) return res.status(500).json({ message: "Could not build the export" })
            const units = await unitsForShop(req.shop.ID)
            const num = (v) => v === null || v === undefined ? '' : money(v)
            // price = the unit that sells 1 stock unit; every other unit goes in "units" as name:amount:price
            const priceOf = (list) => { const one = list.find(u => u.units_per === 1); return one ? one.price : null }
            const others = (list) => {
                const one = list.find(u => u.units_per === 1)
                return list.filter(u => u !== one).map(u => `${u.name}:${u.units_per}:${u.price}`).join('|')
            }
            audit(req, 'export.products', 'export', null, `Exported ${rows.length} products`)
            send(res, `${fileSlug(req)}-products.xlsx`, [{
                name: 'Products',
                cols: [{ wch: 16 }, { wch: 40 }, { wch: 18 }, { wch: 6 }, { wch: 10 }, { wch: 10 }, { wch: 36 }, { wch: 8 }, { wch: 16 }, { wch: 9 }, { wch: 50 }, { wch: 9 }],
                // Same headers the import understands (stock is only filled for tracked products)
                data: [
                    ['barcode', 'name', 'category', 'unit', 'price', 'cost', 'units', 'stock', 'low_stock_alert', 'archived', 'description', 'calories'],
                    ...rows.map(p => {
                        const list = units.get(p.ID) || []
                        return [p.barcode || '', p.name, p.category || '', p.base_unit, num(priceOf(list)), num(p.cost), others(list),
                            Number(p.track_stock) ? Number(p.stock) : '', Number(p.track_stock) ? Number(p.low_stock_threshold) : '',
                            Number(p.archived) ? 'yes' : '', p.description || '', p.calories === null ? '' : Number(p.calories)]
                    }),
                ]
            }])
        },
        middlewares: MANAGE
    },
    {
        method: "get",
        path: "/export/orders",
        callback: async (req, res) => {
            const range = readRange(req)
            if( range.error ) return res.status(400).json({ message: range.error })
            const rows = await query(
                `SELECT number, DATE_FORMAT(date_created, '%Y-%m-%d %H:%i') AS date, status, fulfillment, payment_method, payment_status,
                        customer_name, customer_phone, customer_email, address, subtotal, delivery_fee, total, cancel_reason
                 FROM orders WHERE shop_id = ? AND date_created >= ? AND date_created < ? ORDER BY date_created ASC`,
                [req.shop.ID, range.start, range.end]
            )
            if( !rows ) return res.status(500).json({ message: "Could not build the export" })
            audit(req, 'export.orders', 'export', null, `Exported online orders ${range.from} to ${range.to}`)
            send(res, `${fileSlug(req)}-orders-${range.from}-to-${range.to}.xlsx`, [{
                name: 'Online orders',
                cols: [{ wch: 8 }, { wch: 17 }, { wch: 11 }, { wch: 10 }, { wch: 9 }, { wch: 9 }, { wch: 22 }, { wch: 16 }, { wch: 24 }, { wch: 30 }, { wch: 11 }, { wch: 11 }, { wch: 11 }, { wch: 30 }],
                data: [
                    ['Order #', 'Date', 'Status', 'Fulfillment', 'Payment', 'Paid', 'Customer', 'Phone', 'Email', 'Address', 'Subtotal', 'Delivery fee', 'Total', 'Cancel reason'],
                    ...rows.map(o => [o.number, o.date, o.status, o.fulfillment, o.payment_method, o.payment_status === 'paid' ? 'yes' : 'no',
                        o.customer_name, o.customer_phone, o.customer_email || '', o.address || '', money(o.subtotal), money(o.delivery_fee), money(o.total), o.cancel_reason || '']),
                ]
            }])
        },
        middlewares: MANAGE
    },
    {
        /** The whole customer list with their figures */
        method: "get",
        path: "/export/customers",
        callback: async (req, res) => {
            const rows = await query(
                `SELECT c.name, c.phone, c.email, c.address, c.tags, DATE_FORMAT(c.birthday, '%Y-%m-%d') AS birthday, c.marketing_opt_in, c.stamps,
                        c.account_since IS NOT NULL AS has_account, c.note,
                        DATE_FORMAT(c.first_seen, '%Y-%m-%d') AS first_seen, DATE_FORMAT(c.last_seen, '%Y-%m-%d') AS last_seen,
                        COUNT(t.ID) AS orders, COALESCE(SUM(${SALE_TOTAL}), 0) AS spent
                 FROM customers c LEFT JOIN transactions t ON t.shop_id = c.shop_id AND t.customer_id = c.ID
                 WHERE c.shop_id = ? GROUP BY c.ID ORDER BY c.name ASC`,
                [req.shop.ID]
            )
            if( !rows ) return res.status(500).json({ message: "Could not build the export" })
            audit(req, 'export.customers', 'export', null, `Exported ${rows.length} customers`)
            send(res, `${fileSlug(req)}-customers.xlsx`, [{
                name: 'Customers',
                cols: [{ wch: 24 }, { wch: 16 }, { wch: 26 }, { wch: 30 }, { wch: 16 }, { wch: 11 }, { wch: 8 }, { wch: 7 }, { wch: 8 }, { wch: 11 }, { wch: 11 }, { wch: 8 }, { wch: 11 }, { wch: 30 }],
                data: [
                    ['Name', 'Mobile', 'Email', 'Address', 'Tags', 'Birthday', 'Offers', 'Stamps', 'Account', 'First seen', 'Last seen', 'Orders', 'Spent', 'Note'],
                    ...rows.map(c => [c.name, c.phone, c.email || '', c.address || '', c.tags || '', c.birthday || '', Number(c.marketing_opt_in) ? 'yes' : 'no',
                        Number(c.stamps), Number(c.has_account) ? 'yes' : 'no', c.first_seen || '', c.last_seen || '', Number(c.orders), money(c.spent), c.note || '']),
                ]
            }])
        },
        middlewares: MANAGE
    },
]
