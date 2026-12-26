/**
 * Stable error codes returned to clients. The frontend translates these; never change an existing value.
 * Feature-specific codes (e.g. OUT_OF_STOCK) are added here by the feature that needs them.
 */
export const ErrorCode = {
  BAD_USER_INPUT: 'BAD_USER_INPUT',
  /** Malformed GraphQL HTTP request, e.g. no query string (set by Yoga). */
  BAD_REQUEST: 'BAD_REQUEST',
  UNAUTHENTICATED: 'UNAUTHENTICATED',
  FORBIDDEN: 'FORBIDDEN',
  NOT_FOUND: 'NOT_FOUND',
  PAYLOAD_TOO_LARGE: 'PAYLOAD_TOO_LARGE',
  GRAPHQL_PARSE_FAILED: 'GRAPHQL_PARSE_FAILED',
  GRAPHQL_VALIDATION_FAILED: 'GRAPHQL_VALIDATION_FAILED',
  INTERNAL_ERROR: 'INTERNAL_ERROR',
  TOO_MANY_REQUESTS: 'TOO_MANY_REQUESTS',

  // Feature 2: admin login and staff
  INVALID_CREDENTIALS: 'INVALID_CREDENTIALS',
  ACCOUNT_DISABLED: 'ACCOUNT_DISABLED',
  /** The access token has expired: call refreshSession and retry. */
  TOKEN_EXPIRED: 'TOKEN_EXPIRED',
  /** Missing, unknown, expired or revoked refresh token: log in again. */
  REFRESH_TOKEN_INVALID: 'REFRESH_TOKEN_INVALID',
  /** An already-used refresh token was presented again; that whole login was ended. */
  REFRESH_TOKEN_REUSED: 'REFRESH_TOKEN_REUSED',
  PASSWORD_CHANGE_REQUIRED: 'PASSWORD_CHANGE_REQUIRED',
  WEAK_PASSWORD: 'WEAK_PASSWORD',
  EMAIL_TAKEN: 'EMAIL_TAKEN',
  /** The change would leave no active OWNER. */
  LAST_OWNER: 'LAST_OWNER',

  // Feature 4: uploads
  /** The file's real content is not an allowed type for this upload (extension and declared type are ignored). */
  INVALID_FILE_TYPE: 'INVALID_FILE_TYPE',
  /** The stored file is not the size declared when the upload was requested. */
  FILE_SIZE_MISMATCH: 'FILE_SIZE_MISMATCH',
  /** completeUpload was called before the file was uploaded. */
  UPLOAD_NOT_RECEIVED: 'UPLOAD_NOT_RECEIVED',
  /** Another request is processing this upload right now; retry shortly. */
  UPLOAD_PROCESSING: 'UPLOAD_PROCESSING',
  /** The upload cannot be used here: not ready, wrong kind, or already used elsewhere. */
  UPLOAD_NOT_USABLE: 'UPLOAD_NOT_USABLE',
  /** Shop content: the most banners or home sections already exist (`details.max`). */
  CONTENT_LIMIT_REACHED: 'CONTENT_LIMIT_REACHED',

  // Feature 5: catalogue
  /** The slug belongs to another product or category (old slugs stay reserved for their product). */
  SLUG_TAKEN: 'SLUG_TAKEN',
  /** Another variant already has this SKU. */
  SKU_TAKEN: 'SKU_TAKEN',
  /** The product already has a variant in this size and colour. */
  VARIANT_EXISTS: 'VARIANT_EXISTS',
  /** A product cannot be published (or stay published) without this; see details.missing. */
  PRODUCT_INCOMPLETE: 'PRODUCT_INCOMPLETE',
  /** The status change is not allowed (rule 9). */
  INVALID_STATUS_TRANSITION: 'INVALID_STATUS_TRANSITION',

  // Feature 6: online stock
  /** Not enough available stock (on hand minus reserved) for this; see details.variantId. */
  OUT_OF_STOCK: 'OUT_OF_STOCK',
  /** The change would leave less on hand than is reserved for orders; see details.reserved. */
  STOCK_BELOW_RESERVED: 'STOCK_BELOW_RESERVED',

  // Feature 7: phone confirmation
  /** Wrong confirmation code; see details.attemptsLeft. */
  CODE_INVALID: 'CODE_INVALID',
  /** The code has expired: ask for a new one. */
  CODE_EXPIRED: 'CODE_EXPIRED',
  /** The phone number was already confirmed with this code. */
  CODE_ALREADY_USED: 'CODE_ALREADY_USED',
  /** Too many wrong codes: ask for a new one. */
  CODE_ATTEMPTS_EXCEEDED: 'CODE_ATTEMPTS_EXCEEDED',
  /** The SMS could not be sent; try again. */
  SMS_SEND_FAILED: 'SMS_SEND_FAILED',

  // Feature 8: delivery
  /** The delivery zone does not exist or is switched off. */
  DELIVERY_ZONE_UNAVAILABLE: 'DELIVERY_ZONE_UNAVAILABLE',
  /** Shop pickup is switched off. */
  PICKUP_UNAVAILABLE: 'PICKUP_UNAVAILABLE',

  // Feature 9: cart
  /** The product or variant is not for sale (draft, archived or switched off). */
  PRODUCT_UNAVAILABLE: 'PRODUCT_UNAVAILABLE',
  /** Fewer available than asked for; details.available says how many can be bought. */
  NOT_ENOUGH_STOCK: 'NOT_ENOUGH_STOCK',
  /** Too many lines in the cart, or too many of one item (details.max). */
  CART_LIMIT: 'CART_LIMIT',

  // Feature 10: checkout and orders
  /** The cart has issues to fix, or no delivery option (details.issues). Quote it again. */
  CART_NOT_READY: 'CART_NOT_READY',
  /** The total is not the one the buyer saw (details.total). Quote it again. */
  PRICE_CHANGED: 'PRICE_CHANGED',
  /** This payment method is not offered for this cart and delivery. */
  PAYMENT_METHOD_UNAVAILABLE: 'PAYMENT_METHOD_UNAVAILABLE',
  /** The order's hold ran out before it was confirmed. */
  ORDER_EXPIRED: 'ORDER_EXPIRED',
  /** This clientRequestId was already used for another cart. */
  REQUEST_ID_REUSED: 'REQUEST_ID_REUSED',

  // Feature 11: online payments
  /** A payment prompt for this order is still waiting for an answer. */
  PAYMENT_IN_PROGRESS: 'PAYMENT_IN_PROGRESS',
  /** The gateway did not accept the payment request; try again. */
  PAYMENT_START_FAILED: 'PAYMENT_START_FAILED',
  /** The order is already paid. */
  ALREADY_PAID: 'ALREADY_PAID',

  // Feature 12: order processing
  /** DELIVERED and PICKED_UP need the order fully paid first. */
  NOT_FULLY_PAID: 'NOT_FULLY_PAID',
  /** Shipping steps for a pickup order, or pickup steps for a delivered one. */
  DELIVERY_METHOD_MISMATCH: 'DELIVERY_METHOD_MISMATCH',
  /** More than is left to pay, or to refund. */
  AMOUNT_TOO_HIGH: 'AMOUNT_TOO_HIGH',
  /** No money is waiting to be refunded here. */
  NOTHING_TO_REFUND: 'NOTHING_TO_REFUND',
  /** The live session ended (or its end time passed) while the buyer was checking out. */
  LIVE_ENDED: 'LIVE_ENDED',
  /** The live quantity of a product is used up (details: productId, left). */
  LIVE_SOLD_OUT: 'LIVE_SOLD_OUT',
  /** This phone already bought the most allowed at the live price (details: productId, max, bought). */
  LIVE_BUYER_LIMIT: 'LIVE_BUYER_LIMIT',
  /** The one-time owner sign-up was already used: log in instead. */
  OWNER_EXISTS: 'OWNER_EXISTS',
  /** The owner sign-up needs the server's SETUP_TOKEN and it was missing or wrong. */
  SETUP_TOKEN_INVALID: 'SETUP_TOKEN_INVALID',
  /** Another session is already LIVE. */
  LIVE_ALREADY_RUNNING: 'LIVE_ALREADY_RUNNING',
  /** The session cannot start like this (details: why). */
  LIVE_NOT_READY: 'LIVE_NOT_READY',

  // Feature 15: custom DTF orders
  /** The quote's approval time ran out: staff send a new quote. */
  QUOTE_EXPIRED: 'QUOTE_EXPIRED',
  /** The buyer approved an older quote version: show the new one (details: version). */
  QUOTE_CHANGED: 'QUOTE_CHANGED',
  /** Money was paid for this quote: it cannot be changed any more (cancel instead). */
  QUOTE_LOCKED: 'QUOTE_LOCKED',
  /** Printing needs the approval and the deposit first. */
  DEPOSIT_NOT_PAID: 'DEPOSIT_NOT_PAID',
  /** A custom order is packed only after it is printed. */
  NOT_PRINTED: 'NOT_PRINTED',
  /** The chosen shirt (size or colour) is not for sale (details: sizes). */
  SHIRT_UNAVAILABLE: 'SHIRT_UNAVAILABLE',

  // Feature 16: discount codes
  /** The code cannot be used now (details: reason, a DiscountRefusal; minOrderAmount when below it). */
  DISCOUNT_UNAVAILABLE: 'DISCOUNT_UNAVAILABLE',
  /** This phone number already used the code as often as allowed (details: max). */
  DISCOUNT_LIMIT_REACHED: 'DISCOUNT_LIMIT_REACHED',
  /** Another discount already has this code. */
  DISCOUNT_CODE_TAKEN: 'DISCOUNT_CODE_TAKEN',

  // Feature 18: security
  /** The query nests deeper than GRAPHQL_MAX_DEPTH (details: max). */
  QUERY_TOO_DEEP: 'QUERY_TOO_DEEP',
  /** The query asks for too much at once (details: max, cost). */
  QUERY_TOO_COMPLEX: 'QUERY_TOO_COMPLEX',
  /** A request with the refresh cookie came from an origin that is not allowed. */
  CSRF_REJECTED: 'CSRF_REJECTED',

  // POS link (products and stock come from the shop's POS)
  /** This comes from the POS (name, price, cost, sizes, colours, stock): change it there. */
  POS_MANAGED: 'POS_MANAGED',
  /** The POS did not answer or refused; the shop keeps its last copy (details: reason). */
  POS_UNAVAILABLE: 'POS_UNAVAILABLE',
  /**
   * The same checkout (clientRequestId) is still being placed by an earlier request. Not a refusal: the
   * order may still be made, so the buyer sends the same clientRequestId again.
   */
  CHECKOUT_IN_PROGRESS: 'CHECKOUT_IN_PROGRESS',

  // Catalogue-only launch
  /**
   * Orders are not open yet: there is no SMS gateway (pay on delivery needs its code) and no payment
   * gateway. The shop shows its catalogue only (query `ordering`).
   */
  ORDERS_CLOSED: 'ORDERS_CLOSED',
} as const;

export type ErrorCode = (typeof ErrorCode)[keyof typeof ErrorCode];
