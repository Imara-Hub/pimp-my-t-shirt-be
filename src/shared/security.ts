/** GraphQL limits (Feature 18). The deepest query the dashboard and storefront send is about 7. */
export const GRAPHQL_MAX_DEPTH = 12;
/**
 * Cost: every field costs 1, times the page sizes (`first`) of the lists above it. A variable
 * `first` counts as the largest page (100). A full staff order list (100 orders with their lines)
 * is about 3 000.
 */
export const GRAPHQL_MAX_COST = 10_000;
/** Above this many tokens a document is not even parsed. */
export const GRAPHQL_MAX_TOKENS = 10_000;
/** The largest `first` any list accepts (zPageArgs). */
export const MAX_PAGE_SIZE = 100;

/** Headers a browser may send to /graphql from an allowed origin. */
export const CORS_ALLOWED_HEADERS = ['content-type', 'authorization', 'x-request-id'];
/** How long a browser may cache a CORS preflight answer, in seconds. */
export const CORS_MAX_AGE_SECONDS = 600;
