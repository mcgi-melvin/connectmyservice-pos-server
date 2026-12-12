/**
 * Kinds of shop an owner can register, and the extra details each kind asks for during onboarding.
 * The browser renders the onboarding form from this list (GET /shop-types), and the server
 * validates against it, so this file is the one place to add a type or a field.
 *
 * Field kinds: text, number, boolean, select (one of options), multiselect (any of options).
 */

const DINING_OPTIONS = [
    {value: 'dine_in', label: 'Dine-in'},
    {value: 'takeout', label: 'Takeout'},
    {value: 'delivery', label: 'Delivery'},
]

const SHOP_TYPES = [
    {
        code: 'grocery',
        name: 'Grocery / Sari-sari store',
        description: 'Packaged goods, snacks, drinks and household items.',
        icon: 'pi pi-shopping-cart',
        fields: [
            {key: 'store_size', label: 'Store size', kind: 'select', required: true, options: [
                {value: 'sari_sari', label: 'Sari-sari / small store'},
                {value: 'minimart', label: 'Mini-mart'},
                {value: 'supermarket', label: 'Supermarket'},
            ]},
            {key: 'uses_barcodes', label: 'I scan barcodes at the counter', kind: 'boolean'},
            {key: 'sells_by_weight', label: 'I sell some items by weight (rice, sugar …)', kind: 'boolean'},
        ],
        starter_categories: ['Beverages', 'Snacks', 'Canned Goods', 'Rice & Grains', 'Condiments', 'Household', 'Personal Care'],
    },
    {
        code: 'restaurant',
        name: 'Restaurant / Eatery',
        description: 'Cooked meals served to dine in or take out.',
        icon: 'pi pi-building',
        fields: [
            {key: 'dining_options', label: 'How do you serve customers?', kind: 'multiselect', required: true, options: DINING_OPTIONS},
            {key: 'table_count', label: 'Number of tables', kind: 'number', min: 0, max: 500, hint: 'Leave at 0 for takeout only'},
            {key: 'seating_capacity', label: 'Seating capacity', kind: 'number', min: 0, max: 5000},
            {key: 'service_charge', label: 'Service charge (%)', kind: 'number', min: 0, max: 30, decimals: 2},
        ],
        starter_categories: ['Rice Meals', 'Main Dishes', 'Appetizers', 'Soups', 'Desserts', 'Drinks'],
    },
    {
        code: 'cafe',
        name: 'Café / Bakery',
        description: 'Coffee, drinks, pastries and baked goods.',
        icon: 'pi pi-sun',
        fields: [
            {key: 'dining_options', label: 'How do you serve customers?', kind: 'multiselect', required: true, options: DINING_OPTIONS},
            {key: 'table_count', label: 'Number of tables', kind: 'number', min: 0, max: 500},
            {key: 'bakes_in_house', label: 'We bake in-house', kind: 'boolean'},
            {key: 'drink_sizes', label: 'Drinks come in sizes (small, medium, large)', kind: 'boolean'},
        ],
        starter_categories: ['Hot Coffee', 'Iced Coffee', 'Non-Coffee', 'Pastries', 'Breads', 'Cakes'],
    },
    {
        code: 'pharmacy',
        name: 'Pharmacy / Drugstore',
        description: 'Medicines, vitamins and health products.',
        icon: 'pi pi-heart',
        fields: [
            {key: 'fda_license_no', label: 'FDA License to Operate (LTO) no.', kind: 'text', required: true, max: 60},
            {key: 'pharmacist_name', label: 'Pharmacist in charge', kind: 'text', required: true, max: 100},
            {key: 'pharmacist_prc_no', label: 'Pharmacist PRC license no.', kind: 'text', required: true, max: 40},
            {key: 'sells_prescription', label: 'We dispense prescription (Rx) medicines', kind: 'boolean'},
            {key: 'tracks_expiry', label: 'Track expiry dates and lot numbers', kind: 'boolean'},
        ],
        starter_categories: ['Prescription Medicines', 'Over-the-Counter', 'Vitamins & Supplements', 'Personal Care', 'Medical Supplies', 'Baby Care'],
    },
    {
        code: 'hardware',
        name: 'Hardware / Construction supply',
        description: 'Tools, building materials, electrical and plumbing.',
        icon: 'pi pi-wrench',
        fields: [
            {key: 'sells_by_length', label: 'I sell items by length or weight (wire, pipes, nails …)', kind: 'boolean'},
            {key: 'offers_delivery', label: 'We deliver to job sites', kind: 'boolean'},
            {key: 'contractor_accounts', label: 'Contractors can buy on account', kind: 'boolean'},
        ],
        starter_categories: ['Tools', 'Building Materials', 'Electrical', 'Plumbing', 'Paint', 'Fasteners'],
    },
    {
        code: 'apparel',
        name: 'Clothing / Accessories',
        description: 'Clothes, shoes, bags and accessories.',
        icon: 'pi pi-tag',
        fields: [
            {key: 'tracks_variants', label: 'Items come in sizes and colors', kind: 'boolean'},
            {key: 'target_market', label: 'Who do you sell to?', kind: 'multiselect', options: [
                {value: 'men', label: 'Men'},
                {value: 'women', label: 'Women'},
                {value: 'kids', label: 'Kids'},
            ]},
            {key: 'return_days', label: 'Days allowed for returns / exchanges', kind: 'number', min: 0, max: 365, hint: '0 means no returns'},
        ],
        starter_categories: ['Tops', 'Bottoms', 'Dresses', 'Shoes', 'Bags', 'Accessories'],
    },
    {
        code: 'services',
        name: 'Salon / Spa / Services',
        description: 'Haircuts, beauty, wellness and other services.',
        icon: 'pi pi-star',
        fields: [
            {key: 'service_type', label: 'Main service', kind: 'select', required: true, options: [
                {value: 'salon', label: 'Hair salon / Barbershop'},
                {value: 'spa', label: 'Spa / Massage'},
                {value: 'nails', label: 'Nail salon'},
                {value: 'laundry', label: 'Laundry'},
                {value: 'repair', label: 'Repair shop'},
                {value: 'other', label: 'Other services'},
            ]},
            {key: 'station_count', label: 'Number of chairs / stations', kind: 'number', min: 0, max: 200},
            {key: 'takes_appointments', label: 'Customers book appointments', kind: 'boolean'},
            {key: 'sells_retail', label: 'We also sell retail products', kind: 'boolean'},
        ],
        starter_categories: ['Services', 'Packages', 'Retail Products'],
    },
    {
        code: 'other',
        name: 'Other',
        description: "Something else — tell us what you sell.",
        icon: 'pi pi-box',
        fields: [
            {key: 'description', label: 'What does your shop sell?', kind: 'text', required: true, max: 255},
        ],
        starter_categories: [],
    },
]

const byCode = (code) => SHOP_TYPES.find(type => type.code === code) || null

/**
 * Checks a type's details against its field list. Unknown keys are dropped.
 * Returns {details} or {error}.
 */
const validateDetails = (code, input) => {
    const type = byCode(code)
    if( !type ) return {error: 'Choose what kind of shop this is'}
    const source = input && typeof input === 'object' && !Array.isArray(input) ? input : {}
    const details = {}

    for( const field of type.fields ) {
        const raw = source[field.key]
        const empty = raw === undefined || raw === null || raw === '' || (Array.isArray(raw) && !raw.length)

        if( field.kind === 'boolean' ) {
            details[field.key] = raw === true || raw === 1 || raw === '1'
            continue
        }
        if( empty ) {
            if( field.required ) return {error: `${field.label} is required`}
            continue
        }
        if( field.kind === 'text' ) {
            if( typeof raw !== 'string' ) return {error: `Invalid ${field.label}`}
            const value = raw.trim().replace(/\s+/g, ' ')
            if( !value && field.required ) return {error: `${field.label} is required`}
            if( value.length > (field.max || 255) ) return {error: `${field.label} is too long (max ${field.max || 255} characters)`}
            if( value ) details[field.key] = value
        } else if( field.kind === 'number' ) {
            const value = Number(raw)
            if( !Number.isFinite(value) ) return {error: `${field.label} must be a number`}
            if( field.min !== undefined && value < field.min ) return {error: `${field.label} must be at least ${field.min}`}
            if( field.max !== undefined && value > field.max ) return {error: `${field.label} must be at most ${field.max}`}
            const factor = 10 ** (field.decimals || 0)
            details[field.key] = Math.round(value * factor) / factor
        } else if( field.kind === 'select' ) {
            if( !field.options.some(option => option.value === raw) ) return {error: `Choose a valid ${field.label.toLowerCase()}`}
            details[field.key] = raw
        } else if( field.kind === 'multiselect' ) {
            const values = Array.isArray(raw) ? raw : [raw]
            const allowed = field.options.map(option => option.value)
            if( values.some(value => !allowed.includes(value)) ) return {error: `Invalid choice for ${field.label}`}
            details[field.key] = allowed.filter(value => values.includes(value))
        }
    }
    return {details}
}

/**
 * How the register works for a shop, from its type and details (the browser mirrors this in core/shopTypes.ts).
 *  - orderTypes: dine-in / takeout / delivery choices offered at the register (restaurants and cafés); [] otherwise
 *  - tables: number of dine-in tables (0 = type the table in freely, or none)
 *  - serviceCharge: percent added to dine-in orders (restaurants only)
 */
const registerProfile = (shop) => {
    let details = shop && shop.business_details
    if( typeof details === 'string' ) { try { details = JSON.parse(details) } catch (_) { details = null } }
    details = details && typeof details === 'object' ? details : {}
    const type = byCode(shop && shop.business_type)
    const hasField = (key) => !!type && type.fields.some(field => field.key === key)
    const allowed = DINING_OPTIONS.map(option => option.value)
    const orderTypes = hasField('dining_options') && Array.isArray(details.dining_options)
        ? allowed.filter(value => details.dining_options.includes(value)) : []
    const tables = hasField('table_count') ? Math.max(0, Math.floor(Number(details.table_count) || 0)) : 0
    const serviceCharge = hasField('service_charge') ? Math.min(30, Math.max(0, Number(details.service_charge) || 0)) : 0
    return {orderTypes, tables, serviceCharge}
}

module.exports = {SHOP_TYPES, DINING_OPTIONS, byCode, validateDetails, registerProfile}
