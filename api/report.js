const {verifyAuth} = require("../middleware/user")
const {resolveShop, requireShopRole} = require("../middleware/shop")
const {query} = require("../core/db")

const DAY = 24 * 60 * 60 * 1000
const MAX_RANGE_DAYS = 366

const parseDate = (value) => {
    if( typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value) ) return null
    const date = new Date(`${value}T00:00:00`)
    return isNaN(date) ? null : date
}

const toSql = (date) => {
    const pad = (n) => String(n).padStart(2, '0')
    return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} 00:00:00`
}

module.exports = [
    {
        /**
         * Sales summary for the current shop. Query: from, to (YYYY-MM-DD, inclusive, server local time).
         * Defaults to the last 30 days. Sales = sum of item price x quantity (cash paid includes change).
         */
        method: "get",
        path: "/reports/summary",
        callback: async (req, res) => {
            const today = new Date(); today.setHours(0, 0, 0, 0)
            const to = parseDate(req.query.to) || today
            const from = parseDate(req.query.from) || new Date(to.getTime() - 29 * DAY)
            if( from > to ) return res.status(400).json({message: "'from' must be before 'to'"})
            if( (to - from) / DAY > MAX_RANGE_DAYS ) return res.status(400).json({message: `Pick a range of up to ${MAX_RANGE_DAYS} days`})

            const end = new Date(to.getTime() + DAY)
            const range = [req.shop.ID, toSql(from), toSql(end)]
            const inRange = `t.shop_id = ? AND t.date_created >= ? AND t.date_created < ?`

            const [totals, daily, top, bySource, charges] = await Promise.all([
                query(`SELECT COUNT(DISTINCT t.ID) AS transactions,
                              COALESCE(SUM(i.price * i.quantity), 0) AS sales,
                              COALESCE(SUM(IF(i.quantity = FLOOR(i.quantity), i.quantity, 1)), 0) AS items,
                              COALESCE(SUM(CASE WHEN i.cost IS NOT NULL THEN i.price * i.quantity END), 0) AS costed_sales,
                              COALESCE(SUM(i.cost * i.quantity), 0) AS cost
                       FROM transactions t LEFT JOIN transaction_items i ON i.transaction_id = t.ID
                       WHERE ${inRange}`, range),
                query(`SELECT DATE_FORMAT(t.date_created, '%Y-%m-%d') AS day,
                              COUNT(DISTINCT t.ID) AS transactions,
                              COALESCE(SUM(i.price * i.quantity), 0) AS sales
                       FROM transactions t LEFT JOIN transaction_items i ON i.transaction_id = t.ID
                       WHERE ${inRange}
                       GROUP BY day ORDER BY day ASC`, range),
                query(`SELECT i.product_id, MAX(i.product_name) AS name,
                              SUM(i.quantity) AS quantity, SUM(i.price * i.quantity) AS sales
                       FROM transactions t INNER JOIN transaction_items i ON i.transaction_id = t.ID
                       WHERE ${inRange}
                       GROUP BY i.product_id ORDER BY sales DESC LIMIT 10`, range),
                query(`SELECT t.source, COUNT(DISTINCT t.ID) AS transactions, COALESCE(SUM(i.price * i.quantity), 0) AS sales
                       FROM transactions t LEFT JOIN transaction_items i ON i.transaction_id = t.ID
                       WHERE ${inRange}
                       GROUP BY t.source`, range),
                // Service charge sits on the receipt, not on its items (restaurants, dine-in)
                query(`SELECT COALESCE(SUM(t.service_charge), 0) AS service_charge,
                              COALESCE(SUM(t.discount + t.vat_exempt), 0) AS discounts,
                              COUNT(CASE WHEN t.discount > 0 THEN 1 END) AS discounted
                       FROM transactions t WHERE ${inRange}`, range)
            ])
            if( !totals || !daily || !top || !bySource || !charges ) return res.status(500).json({message: "Could not build the report"})

            // Fill days without sales so the chart has a continuous axis
            const byDay = new Map(daily.map(d => [d.day, d]))
            const days = []
            for( let d = new Date(from); d <= to; d = new Date(d.getTime() + DAY) ) {
                const key = toSql(d).slice(0, 10)
                const row = byDay.get(key)
                days.push({ day: key, transactions: row ? Number(row.transactions) : 0, sales: row ? Math.round(Number(row.sales) * 100) / 100 : 0 })
            }

            const t = totals[0] || {}
            const round = (n) => Math.round(Number(n || 0) * 100) / 100
            const sales = round(t.sales)
            const count = Number(t.transactions || 0)
            const costedSales = round(t.costed_sales), cost = round(t.cost)
            res.json({
                from: toSql(from).slice(0, 10),
                to: toSql(to).slice(0, 10),
                totals: {
                    sales,
                    transactions: count,
                    // A line sold by weight counts as one item
                    items: Number(t.items || 0),
                    average: count ? Math.round(sales / count * 100) / 100 : 0,
                    // Profit only counts lines whose product had a cost set at the time of sale
                    cost,
                    profit: round(costedSales - cost),
                    costed_sales: costedSales,
                    service_charge: round(charges[0] && charges[0].service_charge),
                    // Senior / PWD: 20% discounts plus VAT exemptions, and on how many sales
                    discounts: round(charges[0] && charges[0].discounts),
                    discounted_sales: Number((charges[0] && charges[0].discounted) || 0),
                },
                days,
                by_source: ['pos', 'online'].map(source => {
                    const row = bySource.find(r => r.source === source)
                    return { source, transactions: row ? Number(row.transactions) : 0, sales: row ? Math.round(Number(row.sales) * 100) / 100 : 0 }
                }),
                top_products: top.map(p => ({ product_id: p.product_id, name: p.name, quantity: Math.round(Number(p.quantity) * 1000) / 1000, sales: Math.round(Number(p.sales) * 100) / 100 }))
            })
        },
        middlewares: [verifyAuth, resolveShop, requireShopRole('owner', 'manager')]
    }
]
