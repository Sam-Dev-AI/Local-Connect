export type DirectoryHandleWithPermission = FileSystemDirectoryHandle & {
  queryPermission?: (options: {mode: 'readwrite'}) => Promise<PermissionState>
  requestPermission?: (options: {mode: 'readwrite'}) => Promise<PermissionState>
}

export const READ_WRITE_MODE = {mode: 'readwrite'} as const

/**
 * Ensures the default Local Transfer Library root and its Media / Messages
 * subfolders exist right after folder access is granted on Android.
 */
export async function ensureDefaultLibraryFolders(
  parent: FileSystemDirectoryHandle,
  archiveFolderName = 'Local Transfer Library',
): Promise<{root: FileSystemDirectoryHandle; created: boolean}> {
  let root = parent
  let created = false
  if (parent.name !== archiveFolderName) {
    try {
      root = await parent.getDirectoryHandle(archiveFolderName)
    } catch (error) {
      if ((error as Error).name !== 'NotFoundError') throw error
      root = await parent.getDirectoryHandle(archiveFolderName, {create: true})
      created = true
    }
  }
  await root.getDirectoryHandle('Media', {create: true})
  await root.getDirectoryHandle('Messages', {create: true})
  return {root, created}
}

export async function hasFolderAccess(handle?: DirectoryHandleWithPermission): Promise<boolean> {
  if (!handle?.queryPermission) return true
  return (await handle.queryPermission(READ_WRITE_MODE)) === 'granted'
}

export async function requestFolderAccess(handle?: DirectoryHandleWithPermission): Promise<boolean> {
  if (!handle?.requestPermission) return false
  return (await handle.requestPermission(READ_WRITE_MODE)) === 'granted'
}
