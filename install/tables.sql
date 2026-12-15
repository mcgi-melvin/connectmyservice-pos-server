CREATE TABLE IF NOT EXISTS users (
    ID VARCHAR(45) NOT NULL UNIQUE DEFAULT (SHA1(MD5(UUID()))),
    email VARCHAR(100) NOT NULL UNIQUE,
    username VARCHAR(20) NOT NULL UNIQUE,
    password VARCHAR(100) NOT NULL,
    first_name VARCHAR(20) NOT NULL,
    last_name VARCHAR(20) NOT NULL,
    role VARCHAR(15) NOT NULL DEFAULT 'customer',
    suspended_at DATETIME,
    suspended_reason VARCHAR(255),
    last_login DATETIME,
    date_created TIMESTAMP DEFAULT CURRENT_TIMESTAMP(),
    PRIMARY KEY (ID)
);

CREATE TABLE IF NOT EXISTS user_options (
    ID BIGINT NOT NULL UNIQUE DEFAULT (UUID_SHORT()),
    name VARCHAR(100) NOT NULL,
    value VARCHAR(255),
    user_id VARCHAR(255) NOT NULL,
    date_created TIMESTAMP DEFAULT CURRENT_TIMESTAMP(),
    PRIMARY KEY (ID),
    FOREIGN KEY (user_id) REFERENCES users (ID)
);

CREATE TABLE IF NOT EXISTS user_sessions (
    ID VARCHAR(45) NOT NULL UNIQUE DEFAULT (SHA1(MD5(UUID()))),
    user_id VARCHAR(255) NOT NULL,
    token VARCHAR(45) NOT NULL DEFAULT (SHA1(MD5(UUID()))),
    expires BIGINT DEFAULT (TIME(NOW() + INTERVAL 1 HOUR)),
    date_created TIMESTAMP DEFAULT CURRENT_TIMESTAMP(),
    PRIMARY KEY (ID),
    FOREIGN KEY (user_id) REFERENCES users (ID)
);

CREATE TABLE IF NOT EXISTS shops (
    ID VARCHAR(45) NOT NULL UNIQUE DEFAULT (SHA1(MD5(UUID()))),
    name VARCHAR(100) NOT NULL,
    slug VARCHAR(60) NOT NULL UNIQUE,
    owner_id VARCHAR(45) NOT NULL,
    business_type VARCHAR(30),
    business_details JSON,
    address VARCHAR(255),
    phone VARCHAR(40),
    messenger VARCHAR(100), -- Facebook page username or m.me link, for the shop page's Message button
    viber VARCHAR(40), -- Viber number
    receipt_footer VARCHAR(255),
    vat_registered TINYINT(1) NOT NULL DEFAULT 0, -- prices include 12% VAT; senior/PWD sales are VAT-exempt
    tin VARCHAR(20), -- printed on receipts
    logo VARCHAR(100), -- logo file name in uploads/logos
    accent VARCHAR(20), -- color theme name (see core/branding.js); NULL = default teal
    online_enabled TINYINT(1) NOT NULL DEFAULT 0,
    pickup_enabled TINYINT(1) NOT NULL DEFAULT 1,
    delivery_enabled TINYINT(1) NOT NULL DEFAULT 0,
    delivery_fee DECIMAL(10,2) NOT NULL DEFAULT 0,
    delivery_zones JSON, -- [{name, fee}]; when set, the fee depends on the customer's area
    min_order DECIMAL(10,2) NOT NULL DEFAULT 0,
    opening_hours VARCHAR(255), -- free-text note shown with the hours (e.g. "Closed on holidays")
    hours JSON, -- weekly hours, see core/hours.js; NULL = always open
    prep_minutes SMALLINT NOT NULL DEFAULT 20,
    order_ahead TINYINT(1) NOT NULL DEFAULT 1,
    menu_grouped TINYINT(1) NOT NULL DEFAULT 1, -- online shop lists products under category headings
    hide_out_of_stock TINYINT(1) NOT NULL DEFAULT 1,
    payments_enabled TINYINT(1) NOT NULL DEFAULT 0,
    paymongo_secret_enc TEXT,
    paymongo_mode VARCHAR(10),
    qr_enabled TINYINT(1) NOT NULL DEFAULT 0, -- QR payment (GCash, Maya, banks), checked by the shop
    qr_codes JSON, -- [{id, provider, label, image}], see core/qrCodes.js; images in uploads/qr
    notify_email VARCHAR(100),
    plan_code VARCHAR(20) NOT NULL DEFAULT 'free',
    plan_expires DATETIME,
    status ENUM('active', 'suspended') NOT NULL DEFAULT 'active',
    suspended_reason VARCHAR(255),
    suspended_at DATETIME,
    date_created TIMESTAMP DEFAULT CURRENT_TIMESTAMP(),
    PRIMARY KEY (ID),
    FOREIGN KEY (owner_id) REFERENCES users (ID)
);

CREATE TABLE IF NOT EXISTS shop_members (
    ID BIGINT NOT NULL UNIQUE DEFAULT (UUID_SHORT()),
    shop_id VARCHAR(45) NOT NULL,
    user_id VARCHAR(45) NOT NULL,
    role ENUM('owner', 'manager', 'cashier') NOT NULL DEFAULT 'cashier',
    date_created TIMESTAMP DEFAULT CURRENT_TIMESTAMP(),
    PRIMARY KEY (ID),
    UNIQUE KEY shop_members_shop_user (shop_id, user_id),
    FOREIGN KEY (shop_id) REFERENCES shops (ID),
    FOREIGN KEY (user_id) REFERENCES users (ID)
);

-- Links a shop has given up: they stay reserved for that shop and redirect to its current link
CREATE TABLE IF NOT EXISTS shop_slug_history (
    ID BIGINT NOT NULL UNIQUE DEFAULT (UUID_SHORT()),
    slug VARCHAR(60) NOT NULL,
    shop_id VARCHAR(45) NOT NULL,
    date_created TIMESTAMP DEFAULT CURRENT_TIMESTAMP(),
    PRIMARY KEY (ID),
    UNIQUE KEY shop_slug_history_slug (slug),
    KEY shop_slug_history_shop (shop_id),
    FOREIGN KEY (shop_id) REFERENCES shops (ID)
);

CREATE TABLE IF NOT EXISTS products (
    ID VARCHAR(45) NOT NULL UNIQUE DEFAULT (SHA1(MD5(UUID()))),
    shop_id VARCHAR(45) NOT NULL,
    barcode VARCHAR(100) NULL, -- optional: coffee shops, eateries etc. sell items without barcodes
    name VARCHAR(100) NOT NULL,
    description TEXT NULL, -- optional: what's included, ingredients, allergens …
    calories INT UNSIGNED NULL, -- optional: kcal per serving
    image VARCHAR(100) NULL, -- photo file name in uploads/products
    category_id BIGINT NULL,
    sort INT NOT NULL DEFAULT 0, -- order inside its category on the online shop (ties by name)
    featured_rank SMALLINT NULL, -- NULL = not featured; else its place in the online shop's Featured row
    online_hidden TINYINT(1) NOT NULL DEFAULT 0, -- 1 = register only, not on the online shop
    base_unit VARCHAR(10) NOT NULL DEFAULT 'pc',
    allow_decimal TINYINT(1) NOT NULL DEFAULT 0,
    cost DECIMAL(10,2) NULL,
    archived TINYINT(1) NOT NULL DEFAULT 0,
    track_stock TINYINT(1) NOT NULL DEFAULT 0,
    stock DECIMAL(12,3) NOT NULL DEFAULT 0,
    low_stock_threshold DECIMAL(12,3) NOT NULL DEFAULT 5,
    pack_size INT NOT NULL DEFAULT 1, -- legacy, replaced by product_units.units_per
    user_id VARCHAR(255) NOT NULL,
    date_created TIMESTAMP DEFAULT CURRENT_TIMESTAMP(),
    PRIMARY KEY (ID),
    UNIQUE KEY products_shop_barcode (shop_id, barcode),
    FOREIGN KEY (shop_id) REFERENCES shops (ID),
    FOREIGN KEY (user_id) REFERENCES users (ID)
);

CREATE TABLE IF NOT EXISTS product_options (
    ID BIGINT NOT NULL UNIQUE DEFAULT (UUID_SHORT()),
    name VARCHAR(45) NOT NULL,
    value VARCHAR(255),
    product_id VARCHAR(40) NOT NULL,
    date_created TIMESTAMP DEFAULT CURRENT_TIMESTAMP(),
    PRIMARY KEY (ID),
    FOREIGN KEY (product_id) REFERENCES products (ID)
);

CREATE TABLE IF NOT EXISTS product_categories (
    ID BIGINT NOT NULL UNIQUE DEFAULT (UUID_SHORT()),
    shop_id VARCHAR(45) NOT NULL,
    name VARCHAR(45) NOT NULL,
    description VARCHAR(500),
    sort INT NOT NULL DEFAULT 0, -- order on the online shop (ties by name)
    date_created TIMESTAMP DEFAULT CURRENT_TIMESTAMP(),
    FOREIGN KEY (shop_id) REFERENCES shops (ID)
);

ALTER TABLE products ADD CONSTRAINT products_category_fk FOREIGN KEY (category_id) REFERENCES product_categories (ID) ON DELETE SET NULL;

CREATE TABLE IF NOT EXISTS product_brands (
    ID BIGINT NOT NULL UNIQUE DEFAULT (UUID_SHORT()),
    shop_id VARCHAR(45) NOT NULL,
    name VARCHAR(45) NOT NULL,
    description VARCHAR(500) NOT NULL,
    image VARCHAR(100),
    date_created TIMESTAMP DEFAULT CURRENT_TIMESTAMP(),
    FOREIGN KEY (shop_id) REFERENCES shops (ID)
);

-- Ways to sell a product (Piece, Pack, Dozen, Box, kg …). units_per = base units taken from stock per sale.
CREATE TABLE IF NOT EXISTS product_units (
    ID BIGINT NOT NULL UNIQUE DEFAULT (UUID_SHORT()),
    shop_id VARCHAR(45) NOT NULL,
    product_id VARCHAR(45) NOT NULL,
    name VARCHAR(40) NOT NULL,
    units_per DECIMAL(12,3) NOT NULL DEFAULT 1,
    price DECIMAL(10,2) NOT NULL,
    barcode VARCHAR(100) NULL,
    is_default TINYINT(1) NOT NULL DEFAULT 0,
    sort INT NOT NULL DEFAULT 0,
    archived TINYINT(1) NOT NULL DEFAULT 0,
    date_created TIMESTAMP DEFAULT CURRENT_TIMESTAMP(),
    PRIMARY KEY (ID),
    KEY product_units_product (product_id, archived, sort),
    KEY product_units_barcode (shop_id, barcode),
    FOREIGN KEY (shop_id) REFERENCES shops (ID),
    FOREIGN KEY (product_id) REFERENCES products (ID)
);

CREATE TABLE IF NOT EXISTS product_unit_prices (
    ID BIGINT NOT NULL UNIQUE DEFAULT (UUID_SHORT()),
    unit_id BIGINT NOT NULL,
    product_id VARCHAR(45) NOT NULL,
    price DECIMAL(10,2) NOT NULL,
    user_id VARCHAR(45) NULL,
    date_created TIMESTAMP DEFAULT CURRENT_TIMESTAMP(),
    PRIMARY KEY (ID),
    KEY product_unit_prices_unit (unit_id, date_created),
    FOREIGN KEY (product_id) REFERENCES products (ID)
);

-- Add-ons (size, sugar level, extra shot, toppings …). A group is shared by the products linked to it.
-- min_select 0 = optional, 1+ = required; max_select 0 = no limit.
CREATE TABLE IF NOT EXISTS modifier_groups (
    ID BIGINT NOT NULL UNIQUE DEFAULT (UUID_SHORT()),
    shop_id VARCHAR(45) NOT NULL,
    name VARCHAR(60) NOT NULL,
    min_select INT NOT NULL DEFAULT 0,
    max_select INT NOT NULL DEFAULT 1,
    sort INT NOT NULL DEFAULT 0,
    archived TINYINT(1) NOT NULL DEFAULT 0,
    date_created TIMESTAMP DEFAULT CURRENT_TIMESTAMP(),
    PRIMARY KEY (ID),
    KEY modifier_groups_shop (shop_id, archived, sort),
    FOREIGN KEY (shop_id) REFERENCES shops (ID)
);

CREATE TABLE IF NOT EXISTS modifier_options (
    ID BIGINT NOT NULL UNIQUE DEFAULT (UUID_SHORT()),
    shop_id VARCHAR(45) NOT NULL,
    group_id BIGINT NOT NULL,
    name VARCHAR(60) NOT NULL,
    price DECIMAL(10,2) NOT NULL DEFAULT 0,
    max_quantity INT NOT NULL DEFAULT 1, -- how many of this option one item can have (e.g. 3x Extra rice)
    show_on VARCHAR(10) NOT NULL DEFAULT 'all', -- 'all' products of the group, 'only' / 'except' the ones in modifier_option_products
    is_default TINYINT(1) NOT NULL DEFAULT 0, -- picked in advance
    available TINYINT(1) NOT NULL DEFAULT 1, -- 0 = sold out for now
    sort INT NOT NULL DEFAULT 0,
    archived TINYINT(1) NOT NULL DEFAULT 0,
    date_created TIMESTAMP DEFAULT CURRENT_TIMESTAMP(),
    PRIMARY KEY (ID),
    KEY modifier_options_group (group_id, archived, sort),
    FOREIGN KEY (shop_id) REFERENCES shops (ID),
    FOREIGN KEY (group_id) REFERENCES modifier_groups (ID)
);

CREATE TABLE IF NOT EXISTS product_modifier_groups (
    product_id VARCHAR(45) NOT NULL,
    group_id BIGINT NOT NULL,
    sort INT NOT NULL DEFAULT 0,
    PRIMARY KEY (product_id, group_id),
    KEY product_modifier_groups_group (group_id),
    FOREIGN KEY (product_id) REFERENCES products (ID),
    FOREIGN KEY (group_id) REFERENCES modifier_groups (ID)
);

-- Products an add-on option is limited to ('only') or kept off ('except'), see modifier_options.show_on
CREATE TABLE IF NOT EXISTS modifier_option_products (
    option_id BIGINT NOT NULL,
    product_id VARCHAR(45) NOT NULL,
    PRIMARY KEY (option_id, product_id),
    KEY modifier_option_products_product (product_id),
    FOREIGN KEY (option_id) REFERENCES modifier_options (ID),
    FOREIGN KEY (product_id) REFERENCES products (ID)
);

-- Legacy (before phase 6). Kept for history only.
CREATE TABLE IF NOT EXISTS product_prices (
    ID VARCHAR(40) NOT NULL UNIQUE DEFAULT (UUID_SHORT()),
    value FLOAT NOT NULL,
    type ENUM('price', 'price_per_pack') NOT NULL DEFAULT 'price',
    product_id VARCHAR(40) NOT NULL,
    date_created TIMESTAMP DEFAULT CURRENT_TIMESTAMP(),
    PRIMARY KEY (ID),
    FOREIGN KEY (product_id) REFERENCES products (ID)
);

CREATE TABLE IF NOT EXISTS transactions (
    ID VARCHAR(45) NOT NULL UNIQUE DEFAULT (SHA1(MD5(UUID()))),
    receipt_no INT,
    public_token VARCHAR(45) UNIQUE,
    shop_id VARCHAR(45) NOT NULL,
    user_id VARCHAR(45) NOT NULL,
    amount_paid DECIMAL(10,2) NOT NULL,
    source ENUM('pos', 'online') NOT NULL DEFAULT 'pos',
    order_type VARCHAR(20) NULL, -- restaurants / cafés: dine_in, takeout or delivery
    table_no VARCHAR(20) NULL, -- dine-in table
    service_charge DECIMAL(10,2) NOT NULL DEFAULT 0, -- added on top of the items (dine-in)
    discount_holders JSON NULL, -- senior / PWD cardholders: [{kind, name, id_no}]
    party_size INT NULL, -- restaurants: diners sharing the bill (the discount covers the cardholders' share)
    vat_exempt DECIMAL(10,2) NOT NULL DEFAULT 0, -- VAT removed from the cardholders' share (VAT-registered shops)
    discount DECIMAL(10,2) NOT NULL DEFAULT 0, -- 20% senior / PWD discount
    date_created TIMESTAMP DEFAULT CURRENT_TIMESTAMP(),
    PRIMARY KEY (ID),
    UNIQUE KEY transactions_shop_receipt (shop_id, receipt_no),
    FOREIGN KEY (shop_id) REFERENCES shops (ID),
    FOREIGN KEY (user_id) REFERENCES users (ID)
);

CREATE TABLE IF NOT EXISTS transaction_items (
    ID BIGINT NOT NULL UNIQUE DEFAULT (UUID_SHORT()),
    transaction_id VARCHAR(40) NOT NULL,
    product_id VARCHAR(45) NOT NULL,
    product_name VARCHAR(100) NOT NULL,
    unit_id BIGINT NULL,
    unit_name VARCHAR(40) NULL,
    units_per DECIMAL(12,3) NOT NULL DEFAULT 1,
    quantity DECIMAL(12,3) NOT NULL,
    price DECIMAL(10,2) NOT NULL,
    cost DECIMAL(10,2) NULL,
    price_type VARCHAR(20) NULL,
    modifiers TEXT NULL, -- JSON copy of the add-ons picked: [{ group, name, price }]; price already includes them
    note VARCHAR(200) NULL,
    date_created TIMESTAMP DEFAULT CURRENT_TIMESTAMP(),
    PRIMARY KEY (ID),
    FOREIGN KEY (transaction_id) REFERENCES transactions (ID),
    FOREIGN KEY (product_id) REFERENCES products (ID)
);

CREATE TABLE IF NOT EXISTS orders (
    ID VARCHAR(45) NOT NULL UNIQUE DEFAULT (SHA1(MD5(UUID()))),
    shop_id VARCHAR(45) NOT NULL,
    number INT NOT NULL,
    token VARCHAR(45) NOT NULL UNIQUE,
    status ENUM('pending', 'confirmed', 'ready', 'completed', 'cancelled') NOT NULL DEFAULT 'pending',
    fulfillment ENUM('pickup', 'delivery') NOT NULL DEFAULT 'pickup',
    scheduled_for DATETIME NULL, -- NULL = as soon as possible
    ready_at DATETIME NULL, -- estimate set by the shop when accepting
    payment_method ENUM('cash', 'online', 'qr') NOT NULL DEFAULT 'cash',
    payment_status ENUM('unpaid', 'pending', 'paid', 'failed') NOT NULL DEFAULT 'unpaid',
    payment_channel VARCHAR(40), -- QR payment: which code the customer used (e.g. "BPI")
    payment_ref VARCHAR(60), -- QR payment reference number from the customer
    payment_proof VARCHAR(100), -- QR payment screenshot in uploads/payment-proofs (never public)
    paymongo_session_id VARCHAR(100),
    paymongo_checkout_url VARCHAR(255),
    paid_at TIMESTAMP NULL,
    stock_reserved TINYINT(1) NOT NULL DEFAULT 0,
    customer_name VARCHAR(100) NOT NULL,
    customer_phone VARCHAR(40) NOT NULL,
    customer_email VARCHAR(100),
    address VARCHAR(255),
    landmark VARCHAR(255),
    delivery_zone VARCHAR(60),
    latitude DECIMAL(9,6),
    longitude DECIMAL(9,6),
    note VARCHAR(500),
    subtotal DECIMAL(10,2) NOT NULL,
    delivery_fee DECIMAL(10,2) NOT NULL DEFAULT 0,
    total DECIMAL(10,2) NOT NULL,
    cancel_reason VARCHAR(255),
    cancelled_by ENUM('customer', 'shop', 'system'),
    transaction_id VARCHAR(45),
    date_created TIMESTAMP DEFAULT CURRENT_TIMESTAMP(),
    date_updated TIMESTAMP DEFAULT CURRENT_TIMESTAMP() ON UPDATE CURRENT_TIMESTAMP(),
    PRIMARY KEY (ID),
    UNIQUE KEY orders_shop_number (shop_id, number),
    KEY orders_shop_status (shop_id, status),
    FOREIGN KEY (shop_id) REFERENCES shops (ID),
    FOREIGN KEY (transaction_id) REFERENCES transactions (ID)
);

CREATE TABLE IF NOT EXISTS order_items (
    ID BIGINT NOT NULL UNIQUE DEFAULT (UUID_SHORT()),
    order_id VARCHAR(45) NOT NULL,
    product_id VARCHAR(45) NOT NULL,
    product_name VARCHAR(100) NOT NULL,
    unit_id BIGINT NULL,
    unit_name VARCHAR(40) NULL,
    units_per DECIMAL(12,3) NOT NULL DEFAULT 1,
    price_type VARCHAR(20) NULL,
    modifiers TEXT NULL,
    note VARCHAR(200) NULL,
    price DECIMAL(10,2) NOT NULL,
    cost DECIMAL(10,2) NULL,
    quantity DECIMAL(12,3) NOT NULL,
    PRIMARY KEY (ID),
    FOREIGN KEY (order_id) REFERENCES orders (ID),
    FOREIGN KEY (product_id) REFERENCES products (ID)
);

CREATE TABLE IF NOT EXISTS stock_movements (
    ID BIGINT NOT NULL UNIQUE DEFAULT (UUID_SHORT()),
    shop_id VARCHAR(45) NOT NULL,
    product_id VARCHAR(45) NOT NULL,
    quantity_change DECIMAL(12,3) NOT NULL,
    stock_after DECIMAL(12,3) NOT NULL,
    reason ENUM('sale', 'online_order', 'order_cancelled', 'restock', 'adjustment', 'damaged', 'return', 'initial') NOT NULL,
    note VARCHAR(255),
    reference VARCHAR(45),
    user_id VARCHAR(45),
    date_created TIMESTAMP DEFAULT CURRENT_TIMESTAMP(),
    PRIMARY KEY (ID),
    KEY stock_movements_product (product_id, date_created),
    FOREIGN KEY (shop_id) REFERENCES shops (ID),
    FOREIGN KEY (product_id) REFERENCES products (ID)
);

CREATE TABLE IF NOT EXISTS audit_log (
    ID BIGINT NOT NULL UNIQUE DEFAULT (UUID_SHORT()),
    shop_id VARCHAR(45) NOT NULL,
    user_id VARCHAR(45),
    action VARCHAR(50) NOT NULL,
    entity VARCHAR(30) NOT NULL,
    entity_id VARCHAR(45),
    summary VARCHAR(255) NOT NULL,
    details TEXT,
    date_created TIMESTAMP DEFAULT CURRENT_TIMESTAMP(),
    PRIMARY KEY (ID),
    KEY audit_log_shop (shop_id, date_created),
    FOREIGN KEY (shop_id) REFERENCES shops (ID)
);

CREATE TABLE IF NOT EXISTS password_resets (
    ID BIGINT NOT NULL UNIQUE DEFAULT (UUID_SHORT()),
    user_id VARCHAR(45) NOT NULL,
    token_hash CHAR(64) NOT NULL UNIQUE,
    expires BIGINT NOT NULL,
    used TINYINT(1) NOT NULL DEFAULT 0,
    date_created TIMESTAMP DEFAULT CURRENT_TIMESTAMP(),
    PRIMARY KEY (ID),
    FOREIGN KEY (user_id) REFERENCES users (ID)
);

CREATE TABLE IF NOT EXISTS plans (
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
);

INSERT IGNORE INTO plans (code, name, description, price, period_days, max_products, max_staff, online_orders, online_payments, exports, sort) VALUES
    ('free', 'Free', 'For trying it out and small stalls', 0, 30, 100, 1, 1, 0, 0, 0),
    ('pro', 'Pro', 'Unlimited products and staff, online payments and Excel exports', 499, 30, NULL, NULL, 1, 1, 1, 1);

CREATE TABLE IF NOT EXISTS subscription_payments (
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
);

CREATE TABLE IF NOT EXISTS admin_log (
    ID BIGINT NOT NULL UNIQUE DEFAULT (UUID_SHORT()),
    admin_id VARCHAR(45),
    action VARCHAR(50) NOT NULL,
    entity VARCHAR(30) NOT NULL,
    entity_id VARCHAR(45),
    summary VARCHAR(255) NOT NULL,
    date_created TIMESTAMP DEFAULT CURRENT_TIMESTAMP(),
    PRIMARY KEY (ID),
    KEY admin_log_date (date_created)
);
