/**
 * Emails sent to shops and customers. All fire-and-forget.
 */
const {query} = require("./db")
const {notify, appUrl} = require("./mailer")
const {modifiersLabel} = require("./modifiers")
const {formatWhen} = require("./hours")

const peso = (n) => `₱${Number(n || 0).toLocaleString('en-PH', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`

/** Where shop alerts go: the shop's notification email, else the owner's account email */
const shopContact = async (shop_id) => {
    const row = (await query(
        `SELECT shops.name, shops.slug, shops.notify_email, users.email AS owner_email
         FROM shops INNER JOIN users ON users.ID = shops.owner_id WHERE shops.ID = ? LIMIT 1`,
        [shop_id]
    ) || [])[0]
    return row ? { name: row.name, slug: row.slug, email: row.notify_email || row.owner_email } : null
}

const itemLines = (order) => order.items.map(i => {
    const extras = modifiersLabel(i.modifiers, i.note)
    return `${i.quantity} × ${i.product_name}${extras ? ` (${extras})` : ''} — ${peso(i.price * i.quantity)}`
})

const newOrderToShop = async (shop_id, order) => {
    const shop = await shopContact(shop_id)
    if( !shop ) return
    const paid = order.payment_method === 'online'
    const howPaid = paid ? '(paid online)' : order.payment_method === 'qr' ? `(${order.payment_channel || 'QR'} payment: check it in your app)` : '(cash)'
    notify({
        to: shop.email,
        subject: `New order #${order.number}${paid ? ' (paid online)' : ''}${order.scheduled_for ? ` for ${formatWhen(order.scheduled_for)}` : ''} — ${shop.name}`,
        heading: `New ${order.fulfillment} order #${order.number}`,
        lines: [
            `${order.customer_name} · ${order.customer_phone}`,
            ...(order.scheduled_for ? [`Wanted ${formatWhen(order.scheduled_for)}`] : []),
            ...(order.fulfillment === 'delivery' ? [`Deliver to: ${order.address}${order.landmark ? ` (${order.landmark})` : ''}${order.delivery_zone ? ` · ${order.delivery_zone}` : ''}`] : []),
            ...itemLines(order),
            `Total: ${peso(order.total)} ${howPaid}`,
            ...(order.note ? [`Note: ${order.note}`] : []),
        ],
        link: { url: appUrl('/store/orders'), label: 'Open orders' },
    })
}

const STATUS_TEXT = {
    confirmed: (o) => `The shop accepted your order and is preparing it.${o.ready_at ? ` It should be ${o.fulfillment === 'delivery' ? 'on its way' : 'ready'} ${formatWhen(o.ready_at)}.` : ''}`,
    ready: (o) => o.fulfillment === 'delivery' ? `Your order is on its way.` : `Your order is ready for pickup.`,
    completed: () => `Your order is complete. Thank you!`,
    cancelled: (o) => `Your order was cancelled${o.cancel_reason ? `: ${o.cancel_reason}` : '.'}`,
}

const statusToCustomer = async (shop_id, order) => {
    if( !order.customer_email || !STATUS_TEXT[order.status] ) return
    const shop = await shopContact(shop_id)
    if( !shop ) return
    notify({
        to: order.customer_email,
        subject: `Order #${order.number} from ${shop.name}: ${order.status}`,
        heading: `Order #${order.number}`,
        lines: [STATUS_TEXT[order.status](order), `Total: ${peso(order.total)}`],
        link: { url: appUrl(`/s/${shop.slug}/order/${order.token}`), label: 'View your order' },
    })
}

const orderPlacedToCustomer = async (shop_id, order) => {
    if( !order.customer_email ) return
    const shop = await shopContact(shop_id)
    if( !shop ) return
    notify({
        to: order.customer_email,
        subject: `We got your order #${order.number} — ${shop.name}`,
        heading: `Thanks, ${order.customer_name}!`,
        lines: [`${shop.name} received order #${order.number}. We'll email you as it moves along.`, ...itemLines(order), `Total: ${peso(order.total)}`],
        link: { url: appUrl(`/s/${shop.slug}/order/${order.token}`), label: 'Track your order' },
    })
}

const lowStockToShop = async (shop_id, products) => {
    if( !products || !products.length ) return
    const shop = await shopContact(shop_id)
    if( !shop ) return
    notify({
        to: shop.email,
        subject: `Low stock: ${products.map(p => p.name).slice(0, 3).join(', ')}${products.length > 3 ? '…' : ''}`,
        heading: `Running low at ${shop.name}`,
        lines: products.map(p => `${p.name}: ${p.stock_after} left`),
        link: { url: appUrl('/store/manage/products?filter=low'), label: 'Review stock' },
    })
}

module.exports = { shopContact, newOrderToShop, statusToCustomer, orderPlacedToCustomer, lowStockToShop, peso }
