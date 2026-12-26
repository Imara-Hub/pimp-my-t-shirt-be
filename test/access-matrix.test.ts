/**
 * Every staff-only operation, called as each role and as nobody (spec section 5). When a feature adds
 * an operation, add it to OPERATIONS; the last test fails until every root field is listed here.
 */
import { graphql, type GraphQLSchema } from 'graphql';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { StaffPrincipal } from '../src/graphql/context.js';
import { buildSchema } from '../src/graphql/schema.js';
import '../src/lib/locks.js';
import '../src/modules/auth/model.js';
import { ALL_STAFF_ROLES, type StaffRole } from '../src/shared/roles.js';
import { insertStaff } from './helpers/auth.js';
import { principal, testContext } from './helpers/context.js';
import { connectTestDb, disconnectTestDb } from './helpers/db.js';

const ALL: StaffRole[] = [...ALL_STAFF_ROLES];
const UNKNOWN_ID = '64b000000000000000000000';

interface Operation {
  field: string;
  /** Roles the spec allows (OWNER is always allowed). Empty = public. */
  roles: StaffRole[];
  source: string;
}

const OPERATIONS: Operation[] = [
  { field: 'Query.health', roles: [], source: '{ health { status } }' },
  { field: 'Query.ownerSignUpOpen', roles: [], source: '{ ownerSignUpOpen }' },
  {
    field: 'Mutation.signUpOwner',
    roles: [],
    // A weak password: refused by validation, so no OWNER is created by this check.
    source:
      'mutation { signUpOwner(input: { name: "x", email: "x@example.com", password: "x" }) { accessToken } }',
  },
  { field: 'Query.me', roles: ALL, source: '{ me { id } }' },
  {
    field: 'Query.staffMembers',
    roles: ['OWNER'],
    source: '{ staffMembers { edges { cursor } } }',
  },
  {
    field: 'Query.staffMember',
    roles: ['OWNER'],
    source: `{ staffMember(id: "${UNKNOWN_ID}") { id } }`,
  },
  {
    field: 'Mutation.login',
    roles: [],
    source: 'mutation { login(input: { email: "x@example.com", password: "x" }) { accessToken } }',
  },
  {
    field: 'Mutation.refreshSession',
    roles: [],
    source: 'mutation { refreshSession { accessToken } }',
  },
  { field: 'Mutation.logout', roles: [], source: 'mutation { logout }' },
  {
    field: 'Mutation.changePassword',
    roles: ALL,
    source:
      'mutation { changePassword(input: { currentPassword: "x", newPassword: "y" }) { accessToken } }',
  },
  {
    field: 'Mutation.createStaff',
    roles: ['OWNER'],
    source:
      'mutation { createStaff(input: { email: "bad", name: "", role: MANAGER }) { temporaryPassword } }',
  },
  {
    field: 'Mutation.updateStaffRole',
    roles: ['OWNER'],
    source: `mutation { updateStaffRole(id: "${UNKNOWN_ID}", role: MANAGER) { id } }`,
  },
  {
    field: 'Mutation.disableStaff',
    roles: ['OWNER'],
    source: `mutation { disableStaff(id: "${UNKNOWN_ID}") { id } }`,
  },
  {
    field: 'Mutation.enableStaff',
    roles: ['OWNER'],
    source: `mutation { enableStaff(id: "${UNKNOWN_ID}") { id } }`,
  },
  {
    field: 'Mutation.resetStaffPassword',
    roles: ['OWNER'],
    source: `mutation { resetStaffPassword(id: "${UNKNOWN_ID}") { temporaryPassword } }`,
  },
  { field: 'Query.shop', roles: [], source: '{ shop { name { sw en } } }' },
  { field: 'Query.shopSettings', roles: ALL, source: '{ shopSettings { holdMinutes } }' },
  {
    field: 'Mutation.updateShopSettings',
    roles: ['OWNER'],
    // Invalid on purpose, so OWNER gets BAD_USER_INPUT and nothing changes.
    source: 'mutation { updateShopSettings(input: { depositPercent: 150 }) { depositPercent } }',
  },
  {
    field: 'Query.designDownloadUrl',
    roles: ['OWNER', 'MANAGER', 'PRINT_OPERATOR'],
    source: `{ designDownloadUrl(uploadId: "${UNKNOWN_ID}") { url } }`,
  },
  {
    field: 'Mutation.requestImageUpload',
    roles: ['OWNER', 'MANAGER'],
    // Invalid on purpose (size 0): allowed roles get BAD_USER_INPUT, nothing is created.
    source:
      'mutation { requestImageUpload(input: { purpose: PRODUCT_PHOTO, contentType: "image/png", size: 0, fileName: "a.png" }) { uploadId } }',
  },
  {
    field: 'Mutation.completeImageUpload',
    roles: ['OWNER', 'MANAGER'],
    source: `mutation { completeImageUpload(uploadId: "${UNKNOWN_ID}") { id } }`,
  },
  {
    field: 'Mutation.requestDesignUpload',
    roles: [],
    source:
      'mutation { requestDesignUpload(input: { contentType: "text/html", size: 10, fileName: "a.html" }) { uploadId } }',
  },
  {
    field: 'Mutation.completeDesignUpload',
    roles: [],
    source: `mutation { completeDesignUpload(uploadId: "${UNKNOWN_ID}", uploadKey: "x") { id } }`,
  },
  // Feature 5: catalogue. Mutations use unknown ids or invalid input, so nothing changes.
  { field: 'Query.categories', roles: [], source: '{ categories { id } }' },
  { field: 'Query.products', roles: [], source: '{ products { edges { cursor } } }' },
  { field: 'Query.product', roles: [], source: '{ product(slug: "no-such-product") { id } }' },
  { field: 'Query.catalogueCategories', roles: ALL, source: '{ catalogueCategories { id } }' },
  {
    field: 'Query.catalogueProducts',
    roles: ALL,
    source: '{ catalogueProducts { edges { cursor } } }',
  },
  {
    field: 'Query.catalogueProduct',
    roles: ALL,
    source: `{ catalogueProduct(id: "${UNKNOWN_ID}") { id } }`,
  },
  {
    field: 'Mutation.createCategory',
    roles: ['OWNER', 'MANAGER'],
    source: 'mutation { createCategory(input: { name: { sw: "", en: "" } }) { id } }',
  },
  {
    field: 'Mutation.updateCategory',
    roles: ['OWNER', 'MANAGER'],
    source: `mutation { updateCategory(id: "${UNKNOWN_ID}", input: { sortOrder: 1 }) { id } }`,
  },
  {
    field: 'Mutation.createProduct',
    roles: ['OWNER', 'MANAGER'],
    source: `mutation { createProduct(input: { name: { sw: "a", en: "a" }, categoryId: "${UNKNOWN_ID}", price: 0 }) { id } }`,
  },
  {
    field: 'Mutation.createPrintedProduct',
    roles: ['OWNER', 'MANAGER'],
    source: `mutation { createPrintedProduct(input: { baseProductId: "${UNKNOWN_ID}", name: { sw: "a", en: "a" }, printFee: 0 }) { id } }`,
  },
  {
    field: 'Query.posSyncStatus',
    roles: ['OWNER', 'MANAGER'],
    source: '{ posSyncStatus { connected } }',
  },
  {
    field: 'Mutation.syncFromPos',
    roles: ['OWNER', 'MANAGER'],
    source: 'mutation { syncFromPos { status { connected } } }',
  },
  {
    field: 'Mutation.updateProduct',
    roles: ['OWNER', 'MANAGER'],
    source: `mutation { updateProduct(id: "${UNKNOWN_ID}", input: { price: 1000 }) { id } }`,
  },
  {
    field: 'Mutation.setProductStatus',
    roles: ['OWNER', 'MANAGER'],
    source: `mutation { setProductStatus(id: "${UNKNOWN_ID}", status: PUBLISHED) { id } }`,
  },
  {
    field: 'Mutation.publishReadyProducts',
    roles: ['OWNER', 'MANAGER'],
    source: `mutation { publishReadyProducts { published } }`,
  },
  {
    field: 'Mutation.addProductColour',
    roles: ['OWNER', 'MANAGER'],
    source: `mutation { addProductColour(productId: "${UNKNOWN_ID}", input: { name: { sw: "Nyeusi", en: "Black" }, family: BLACK, hex: "#000000" }) { id } }`,
  },
  {
    field: 'Mutation.updateProductColour',
    roles: ['OWNER', 'MANAGER'],
    source: `mutation { updateProductColour(productId: "${UNKNOWN_ID}", colourId: "${UNKNOWN_ID}", input: { hex: "#000000" }) { id } }`,
  },
  {
    field: 'Mutation.setColourPhotos',
    roles: ['OWNER', 'MANAGER'],
    source: `mutation { setColourPhotos(productId: "${UNKNOWN_ID}", colourId: "${UNKNOWN_ID}", uploadIds: []) { id } }`,
  },
  {
    field: 'Mutation.addVariants',
    roles: ['OWNER', 'MANAGER'],
    source: `mutation { addVariants(productId: "${UNKNOWN_ID}", variants: [{ colourId: "${UNKNOWN_ID}", size: M }]) { id } }`,
  },
  {
    field: 'Mutation.updateVariant',
    roles: ['OWNER', 'MANAGER'],
    source: `mutation { updateVariant(id: "${UNKNOWN_ID}", input: { price: 1000 }) { id } }`,
  },
  {
    field: 'Mutation.setVariantActive',
    roles: ['OWNER', 'MANAGER'],
    source: `mutation { setVariantActive(id: "${UNKNOWN_ID}", active: false) { id } }`,
  },
  {
    field: 'Query.auditLog',
    roles: ['OWNER', 'MANAGER'],
    source: '{ auditLog { edges { node { action actor { id } } } } }',
  },
  {
    field: 'Query.stockMovements',
    roles: ['OWNER', 'MANAGER'],
    source: '{ stockMovements { edges { node { id actor { id } } } } }',
  },
  {
    field: 'Query.lowStock',
    roles: ['OWNER', 'MANAGER'],
    source: '{ lowStock { edges { node { id available } } } }',
  },
  {
    field: 'Mutation.receiveStock',
    roles: ['OWNER', 'MANAGER'],
    source: `mutation { receiveStock(input: { variantId: "${UNKNOWN_ID}", quantity: 1, reason: NEW_STOCK }) { id } }`,
  },
  {
    field: 'Mutation.adjustStock',
    roles: ['OWNER', 'MANAGER'],
    source: `mutation { adjustStock(input: { variantId: "${UNKNOWN_ID}", countedOnHand: 1, reason: STOCK_COUNT }) { id } }`,
  },
  {
    field: 'Mutation.writeOffStock',
    roles: ['OWNER', 'MANAGER'],
    source: `mutation { writeOffStock(input: { variantId: "${UNKNOWN_ID}", quantity: 1, reason: DAMAGED }) { id } }`,
  },
  {
    field: 'Query.customers',
    roles: ['OWNER', 'MANAGER', 'ORDER_STAFF'],
    source: '{ customers { edges { node { id phone } } } }',
  },
  {
    field: 'Query.customer',
    roles: ['OWNER', 'MANAGER', 'ORDER_STAFF'],
    source: `{ customer(id: "${UNKNOWN_ID}") { id } }`,
  },
  { field: 'Query.deliveryOptions', roles: [], source: '{ deliveryOptions { zones { id } } }' },
  {
    field: 'Query.deliveryZones',
    roles: ['OWNER', 'MANAGER', 'ORDER_STAFF'],
    source: '{ deliveryZones { id fee } }',
  },
  {
    field: 'Mutation.createDeliveryZone',
    roles: ['OWNER', 'MANAGER'],
    source:
      'mutation { createDeliveryZone(input: { name: { sw: "", en: "" }, fee: -1, estimatedDays: { min: 1, max: 1 } }) { id } }',
  },
  {
    field: 'Mutation.updateDeliveryZone',
    roles: ['OWNER', 'MANAGER'],
    source: `mutation { updateDeliveryZone(id: "${UNKNOWN_ID}", input: { fee: 1 }) { id } }`,
  },
  {
    field: 'Query.quoteCart',
    roles: [],
    source: `{ quoteCart(token: "${'x'.repeat(40)}") { total } }`,
  },
  { field: 'Mutation.createCart', roles: [], source: 'mutation { createCart { token } }' },
  {
    field: 'Mutation.addCartItem',
    roles: [],
    source: `mutation { addCartItem(token: "x", input: { variantId: "${UNKNOWN_ID}", quantity: 1 }) { total } }`,
  },
  {
    field: 'Mutation.setCartItemQuantity',
    roles: [],
    source: `mutation { setCartItemQuantity(token: "x", input: { variantId: "${UNKNOWN_ID}", quantity: 0 }) { total } }`,
  },
  {
    field: 'Mutation.removeCartItem',
    roles: [],
    source: `mutation { removeCartItem(token: "x", variantId: "${UNKNOWN_ID}") { total } }`,
  },
  {
    field: 'Mutation.setCartDelivery',
    roles: [],
    source: 'mutation { setCartDelivery(token: "x", input: { method: PICKUP }) { total } }',
  },
  {
    field: 'Mutation.acceptCartChanges',
    roles: [],
    source: 'mutation { acceptCartChanges(token: "x") { total } }',
  },
  {
    field: 'Query.ordering',
    roles: [],
    source: '{ ordering { ordersOpen } }',
  },
  {
    field: 'Query.trackOrder',
    roles: [],
    source: '{ trackOrder(publicCode: "AAAAAAAA", phone: "0712345678") { status } }',
  },
  {
    field: 'Query.order',
    roles: ['OWNER', 'MANAGER', 'ORDER_STAFF'],
    source: `{ order(id: "${UNKNOWN_ID}") { id } }`,
  },
  {
    field: 'Query.orderByNumber',
    roles: ['OWNER', 'MANAGER', 'ORDER_STAFF'],
    source: '{ orderByNumber(number: "W-999999") { id } }',
  },
  {
    field: 'Mutation.placeOrder',
    roles: [],
    source:
      'mutation { placeOrder(input: { cartToken: "x", clientRequestId: "x", paymentMethod: ONLINE, customer: { name: "x", phone: "x" }, expectedTotal: 0 }) { created } }',
  },
  {
    field: 'Mutation.confirmOrderPhone',
    roles: [],
    source: 'mutation { confirmOrderPhone(publicCode: "x", code: "x") { status } }',
  },
  {
    field: 'Mutation.resendOrderCode',
    roles: [],
    source: 'mutation { resendOrderCode(publicCode: "x") { status } }',
  },
  {
    field: 'Mutation.retryOrderPayment',
    roles: [],
    source: 'mutation { retryOrderPayment(input: { publicCode: "x", phone: "x" }) { status } }',
  },
  {
    field: 'Query.paymentIssues',
    roles: ['OWNER', 'MANAGER'],
    source: '{ paymentIssues { edges { cursor } } }',
  },
  {
    field: 'Query.refundDueOrders',
    roles: ['OWNER', 'MANAGER'],
    source: '{ refundDueOrders { edges { cursor } } }',
  },
  {
    field: 'Query.orders',
    roles: ['OWNER', 'MANAGER', 'ORDER_STAFF'],
    source: '{ orders { edges { cursor } } }',
  },
  {
    field: 'Mutation.updateOrderStatus',
    roles: ['OWNER', 'MANAGER', 'ORDER_STAFF'],
    source: `mutation { updateOrderStatus(id: "${UNKNOWN_ID}", input: { status: PACKED }) { id } }`,
  },
  {
    field: 'Mutation.updateOrderCourier',
    roles: ['OWNER', 'MANAGER', 'ORDER_STAFF'],
    source: `mutation { updateOrderCourier(id: "${UNKNOWN_ID}", input: { name: "x" }) { id } }`,
  },
  {
    field: 'Mutation.addOrderNote',
    roles: ['OWNER', 'MANAGER', 'ORDER_STAFF'],
    source: `mutation { addOrderNote(id: "${UNKNOWN_ID}", text: "x") { id } }`,
  },
  {
    field: 'Mutation.recordOrderPayment',
    roles: ['OWNER', 'MANAGER', 'ORDER_STAFF'],
    source: `mutation { recordOrderPayment(id: "${UNKNOWN_ID}", input: { amount: 1, method: CASH }) { id } }`,
  },
  {
    field: 'Mutation.cancelOrder',
    roles: ['OWNER', 'MANAGER'],
    source: `mutation { cancelOrder(id: "${UNKNOWN_ID}", reason: "x") { id } }`,
  },
  {
    field: 'Mutation.restockReturnedOrder',
    roles: ['OWNER', 'MANAGER'],
    source: `mutation { restockReturnedOrder(id: "${UNKNOWN_ID}") { id } }`,
  },
  {
    field: 'Mutation.recordOrderRefund',
    roles: ['OWNER'],
    source: `mutation { recordOrderRefund(id: "${UNKNOWN_ID}", input: { amount: 1, method: CASH, reference: "xxx" }) { id } }`,
  },
  {
    field: 'Mutation.recordPaymentRefund',
    roles: ['OWNER'],
    source: `mutation { recordPaymentRefund(paymentId: "${UNKNOWN_ID}", input: { method: CASH, reference: "xxx" }) { id } }`,
  },
  {
    field: 'Query.liveSessions',
    roles: ['OWNER', 'MANAGER'],
    source: '{ liveSessions { edges { cursor } } }',
  },
  {
    field: 'Query.liveSession',
    roles: ['OWNER', 'MANAGER'],
    source: `{ liveSession(id: "${UNKNOWN_ID}") { id } }`,
  },
  { field: 'Query.liveLink', roles: [], source: '{ liveLink(code: "ZZZZZZ") { code } }' },
  { field: 'Query.currentLive', roles: [], source: '{ currentLive { code } }' },
  {
    field: 'Mutation.createLiveSession',
    roles: ['OWNER', 'MANAGER'],
    source: `mutation { createLiveSession(input: { title: { sw: "a", en: "a" }, products: [{ productId: "${UNKNOWN_ID}", livePrice: 1 }] }) { id } }`,
  },
  {
    field: 'Mutation.updateLiveSession',
    roles: ['OWNER', 'MANAGER'],
    source: `mutation { updateLiveSession(id: "${UNKNOWN_ID}", input: {}) { id } }`,
  },
  {
    field: 'Mutation.setLiveSessionStatus',
    roles: ['OWNER', 'MANAGER'],
    source: `mutation { setLiveSessionStatus(id: "${UNKNOWN_ID}", status: ENDED) { id } }`,
  },
  {
    field: 'Mutation.openLiveLink',
    roles: [],
    source: 'mutation { openLiveLink(code: "ZZZZZZ") { code } }',
  },
  {
    field: 'Mutation.setCartLiveSession',
    roles: [],
    source: 'mutation { setCartLiveSession(token: "x", code: null) { total } }',
  },
  {
    field: 'Query.discountCodes',
    roles: ['OWNER', 'MANAGER'],
    source: '{ discountCodes { edges { cursor } } }',
  },
  {
    field: 'Query.discountCode',
    roles: ['OWNER', 'MANAGER'],
    source: `{ discountCode(id: "${UNKNOWN_ID}") { id } }`,
  },
  {
    field: 'Mutation.createDiscountCode',
    roles: ['OWNER', 'MANAGER'],
    source: 'mutation { createDiscountCode(input: { code: "a b", type: FIXED, value: 1 }) { id } }',
  },
  {
    field: 'Mutation.updateDiscountCode',
    roles: ['OWNER', 'MANAGER'],
    source: `mutation { updateDiscountCode(id: "${UNKNOWN_ID}", input: { active: false }) { id } }`,
  },
  {
    field: 'Mutation.setCartDiscount',
    roles: [],
    source: 'mutation { setCartDiscount(token: "x", code: null) { total } }',
  },
  {
    field: 'Query.salesReport',
    roles: ['OWNER', 'MANAGER'],
    source:
      '{ salesReport(period: { from: "2027-03-01", to: "2027-03-02" }, groupBy: DAY) { totals { sales } } }',
  },
  {
    field: 'Query.itemSalesReport',
    roles: ['OWNER', 'MANAGER'],
    source:
      '{ itemSalesReport(period: { from: "2027-03-01", to: "2027-03-02" }, groupBy: SIZE) { totals { units } } }',
  },
  {
    field: 'Query.liveSessionReport',
    roles: ['OWNER', 'MANAGER'],
    source: '{ liveSessionReport(period: { from: "2027-03-01", to: "2027-03-02" }) { id } }',
  },
  {
    field: 'Query.stockValueReport',
    roles: ['OWNER', 'MANAGER'],
    source: '{ stockValueReport { totals { units } } }',
  },
  {
    field: 'Query.reportCsv',
    roles: ['OWNER', 'MANAGER'],
    source: '{ reportCsv(report: STOCK_VALUE) { filename } }',
  },
  {
    field: 'Query.notificationOutbox',
    roles: ['OWNER', 'MANAGER'],
    source: '{ notificationOutbox { edges { cursor } } }',
  },
  {
    field: 'Mutation.retryNotification',
    roles: ['OWNER', 'MANAGER'],
    source: `mutation { retryNotification(id: "${UNKNOWN_ID}") { id } }`,
  },
  // Feature 15: custom DTF orders. Unknown ids or invalid input, so nothing changes.
  {
    field: 'Mutation.requestPreviewUpload',
    roles: ['OWNER', 'MANAGER'],
    source:
      'mutation { requestPreviewUpload(input: { contentType: "text/html", size: 10, fileName: "a.html" }) { uploadId } }',
  },
  {
    field: 'Mutation.completePreviewUpload',
    roles: ['OWNER', 'MANAGER'],
    source: `mutation { completePreviewUpload(uploadId: "${UNKNOWN_ID}") { id } }`,
  },
  {
    field: 'Query.customOrders',
    roles: ['OWNER', 'MANAGER', 'ORDER_STAFF', 'PRINT_OPERATOR'],
    source: '{ customOrders { edges { cursor } } }',
  },
  {
    field: 'Query.customOrder',
    roles: ['OWNER', 'MANAGER', 'ORDER_STAFF', 'PRINT_OPERATOR'],
    source: `{ customOrder(id: "${UNKNOWN_ID}") { id } }`,
  },
  {
    field: 'Query.trackCustomOrder',
    roles: [],
    source: '{ trackCustomOrder(publicCode: "AAAAAAAA", phone: "0712345678") { status } }',
  },
  {
    field: 'Mutation.submitCustomOrder',
    roles: [],
    source: `mutation { submitCustomOrder(input: { productId: "${UNKNOWN_ID}", colourId: "${UNKNOWN_ID}", sizes: [], prints: [], designUploadId: "${UNKNOWN_ID}", uploadKey: "x", customer: { name: "A", phone: "0712345678" }, delivery: { method: PICKUP } }) { status } }`,
  },
  {
    field: 'Mutation.approveCustomQuote',
    roles: [],
    source:
      'mutation { approveCustomQuote(input: { publicCode: "AAAAAAAA", phone: "0712345678", version: 1, payChoice: FULL }) { status } }',
  },
  {
    field: 'Mutation.requestCustomChanges',
    roles: [],
    source:
      'mutation { requestCustomChanges(input: { publicCode: "AAAAAAAA", phone: "0712345678", message: "x" }) { status } }',
  },
  {
    field: 'Mutation.payCustomOrder',
    roles: [],
    source:
      'mutation { payCustomOrder(input: { publicCode: "AAAAAAAA", phone: "0712345678" }) { status } }',
  },
  {
    field: 'Mutation.quoteCustomOrder',
    roles: ['OWNER', 'MANAGER'],
    source: `mutation { quoteCustomOrder(id: "${UNKNOWN_ID}", input: { shirtUnitPrice: 1, printUnitPrice: 1, designFee: 0, previewUploadId: "${UNKNOWN_ID}" }) { id } }`,
  },
  {
    field: 'Mutation.updateCustomPrintStatus',
    roles: ['OWNER', 'MANAGER', 'PRINT_OPERATOR'],
    source: `mutation { updateCustomPrintStatus(id: "${UNKNOWN_ID}", status: PRINTED) { id } }`,
  },
  {
    field: 'Mutation.rejectCustomOrder',
    roles: ['OWNER', 'MANAGER'],
    source: `mutation { rejectCustomOrder(id: "${UNKNOWN_ID}", reason: "x") { id } }`,
  },
  {
    field: 'Mutation.cancelCustomOrder',
    roles: ['OWNER', 'MANAGER'],
    source: `mutation { cancelCustomOrder(id: "${UNKNOWN_ID}", reason: "x") { id } }`,
  },
  // Development only (dev.graphql): public, and absent from the production schema (tested below).
  {
    field: 'Query.devSmsInbox',
    roles: [],
    source: '{ devSmsInbox(phone: "0712345678") { text } }',
  },
  {
    field: 'Mutation.devStartPhoneConfirmation',
    roles: [],
    source: 'mutation { devStartPhoneConfirmation(phone: "not a phone") { id } }',
  },
  {
    field: 'Mutation.devResendPhoneCode',
    roles: [],
    source: `mutation { devResendPhoneCode(id: "${UNKNOWN_ID}") { id } }`,
  },
  {
    field: 'Mutation.devCheckPhoneCode',
    roles: [],
    source: `mutation { devCheckPhoneCode(id: "${UNKNOWN_ID}", code: "123456") { id } }`,
  },
  {
    field: 'Mutation.devRecordCustomer',
    roles: [],
    source: 'mutation { devRecordCustomer(input: { phone: "x", name: "x" }) { id } }',
  },
  {
    field: 'Mutation.devSimulatePayment',
    roles: [],
    source:
      'mutation { devSimulatePayment(input: { publicCode: "x", outcome: SUCCEEDED }) { body } }',
  },
  {
    field: 'Mutation.devCheckPendingPayments',
    roles: [],
    source: 'mutation { devCheckPendingPayments }',
  },
  {
    field: 'Query.devEmailInbox',
    roles: [],
    source: '{ devEmailInbox(to: "a@example.com") { subject } }',
  },
  {
    field: 'Mutation.devSendNotifications',
    roles: [],
    source: 'mutation { devSendNotifications }',
  },
  {
    field: 'Mutation.devSendPosCalls',
    roles: [],
    source: 'mutation { devSendPosCalls { sent failed } }',
  },
  {
    field: 'Query.devQuoteDelivery',
    roles: [],
    source: '{ devQuoteDelivery(method: PICKUP, subtotal: 1000) { fee } }',
  },
  // Shop content (storefront banners, featured sections, info pages) and the dashboard home.
  { field: 'Query.homeBanners', roles: [], source: '{ homeBanners { id } }' },
  { field: 'Query.homeSections', roles: [], source: '{ homeSections { id } }' },
  { field: 'Query.infoPage', roles: [], source: '{ infoPage(key: ABOUT) { key } }' },
  { field: 'Query.infoPages', roles: [], source: '{ infoPages { key } }' },
  { field: 'Query.contentBanners', roles: ['MANAGER'], source: '{ contentBanners { id } }' },
  {
    field: 'Query.contentHomeSections',
    roles: ['MANAGER'],
    source: '{ contentHomeSections { id } }',
  },
  { field: 'Query.contentInfoPages', roles: ['MANAGER'], source: '{ contentInfoPages { key } }' },
  {
    field: 'Mutation.createBanner',
    roles: ['MANAGER'],
    source: `mutation { createBanner(input: { title: { sw: "", en: "" }, imageUploadId: "${UNKNOWN_ID}" }) { id } }`,
  },
  {
    field: 'Mutation.updateBanner',
    roles: ['MANAGER'],
    source: `mutation { updateBanner(id: "${UNKNOWN_ID}", input: {}) { id } }`,
  },
  {
    field: 'Mutation.deleteBanner',
    roles: ['MANAGER'],
    source: `mutation { deleteBanner(id: "${UNKNOWN_ID}") }`,
  },
  {
    field: 'Mutation.createHomeSection',
    roles: ['MANAGER'],
    source:
      'mutation { createHomeSection(input: { title: { sw: "", en: "" }, productIds: [] }) { id } }',
  },
  {
    field: 'Mutation.updateHomeSection',
    roles: ['MANAGER'],
    source: `mutation { updateHomeSection(id: "${UNKNOWN_ID}", input: {}) { id } }`,
  },
  {
    field: 'Mutation.deleteHomeSection',
    roles: ['MANAGER'],
    source: `mutation { deleteHomeSection(id: "${UNKNOWN_ID}") }`,
  },
  {
    field: 'Mutation.saveInfoPage',
    roles: ['MANAGER'],
    source:
      'mutation { saveInfoPage(key: ABOUT, input: { title: { sw: "", en: "" }, sections: [], published: false }) { key } }',
  },
  {
    field: 'Query.dashboardSummary',
    roles: ['MANAGER', 'ORDER_STAFF', 'PRINT_OPERATOR'],
    source: '{ dashboardSummary { lowStock } }',
  },
];

let schema: GraphQLSchema;
const people = new Map<StaffRole, StaffPrincipal>();

beforeAll(async () => {
  await connectTestDb();
  schema = buildSchema();
  for (const role of ALL) {
    const s = await insertStaff(role);
    people.set(role, principal(role, { id: s._id.toString() }));
  }
});
afterAll(disconnectTestDb);

async function codeFor(source: string, staff: StaffPrincipal | null): Promise<unknown> {
  const result = await graphql({ schema, source, contextValue: testContext(staff) });
  return result.errors?.[0]?.extensions.code;
}

const ACCESS_CODES = ['UNAUTHENTICATED', 'FORBIDDEN', 'PASSWORD_CHANGE_REQUIRED'];

describe.each(OPERATIONS)('$field', ({ roles, source }) => {
  if (roles.length === 0) {
    it('is public: works without login', async () => {
      expect(ACCESS_CODES).not.toContain(await codeFor(source, null));
    });
    return;
  }

  it('anonymous: UNAUTHENTICATED', async () => {
    expect(await codeFor(source, null)).toBe('UNAUTHENTICATED');
  });

  it.each(ALL)('as %s', async (role) => {
    const code = await codeFor(source, people.get(role)!);
    if (role === 'OWNER' || roles.includes(role)) {
      expect(ACCESS_CODES).not.toContain(code);
    } else {
      expect(code).toBe('FORBIDDEN');
    }
  });
});

it('lists every Query and Mutation field', () => {
  const fields = [schema.getQueryType(), schema.getMutationType()]
    .filter((t) => t != null)
    .flatMap((t) => Object.keys(t.getFields()).map((f) => `${t.name}.${f}`))
    .sort();
  expect(OPERATIONS.map((o) => o.field).sort()).toEqual(fields);
});

it('the production schema has no development-only operations', () => {
  const production = buildSchema({ includeDev: false });
  const fields = [production.getQueryType(), production.getMutationType()]
    .filter((t) => t != null)
    .flatMap((t) => Object.keys(t.getFields()));
  expect(fields.filter((f) => f.startsWith('dev'))).toEqual([]);
  expect(production.getType('DevSms')).toBeUndefined();
  expect(fields).toContain('customers');
  // Every dev operation is named dev..., so the check above covers them all.
  expect(
    OPERATIONS.filter((o) => !fields.includes(o.field.split('.')[1]!)).map((o) => o.field),
  ).toEqual(expect.arrayContaining(['Mutation.devCheckPhoneCode']));
  expect(
    OPERATIONS.filter((o) => !fields.includes(o.field.split('.')[1]!)).every((o) =>
      o.field.split('.')[1]!.startsWith('dev'),
    ),
  ).toBe(true);
});
