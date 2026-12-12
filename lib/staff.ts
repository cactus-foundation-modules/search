import type { SessionUser } from '@/lib/auth/session'
import { hasPermission } from '@/lib/permissions/check'

// Who counts as staff for the product code search switches: a signed-in user
// who can get into the shop's admin. Members and shoppers never do. A failed
// check answers no, so a hiccup only ever narrows what a search can see.
export async function isShopStaff(user: SessionUser | null): Promise<boolean> {
  if (!user) return false
  try {
    return await hasPermission(user, 'shop.access')
  } catch {
    return false
  }
}
