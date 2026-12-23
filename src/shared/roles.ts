/** Admin dashboard roles (spec section 5). OWNER can do everything. */
export const StaffRole = {
  OWNER: 'OWNER',
  MANAGER: 'MANAGER',
  ORDER_STAFF: 'ORDER_STAFF',
  PRINT_OPERATOR: 'PRINT_OPERATOR',
} as const;

export type StaffRole = (typeof StaffRole)[keyof typeof StaffRole];

export const ALL_STAFF_ROLES = Object.values(StaffRole);

export const StaffStatus = {
  ACTIVE: 'ACTIVE',
  DISABLED: 'DISABLED',
} as const;

export type StaffStatus = (typeof StaffStatus)[keyof typeof StaffStatus];
