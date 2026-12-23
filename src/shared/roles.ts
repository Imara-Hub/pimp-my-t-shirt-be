/** Admin dashboard roles (spec section 5). OWNER can do everything. */
export const StaffRole = {
  OWNER: 'OWNER',
  MANAGER: 'MANAGER',
  ORDER_STAFF: 'ORDER_STAFF',
  PRINT_OPERATOR: 'PRINT_OPERATOR',
} as const;

export type StaffRole = (typeof StaffRole)[keyof typeof StaffRole];
