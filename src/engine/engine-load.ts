import { createRequire } from 'node:module'
import { resolve } from 'node:path'

import { GRAPH_QUERY_NATIVE_VERSION } from '../query/graph-query-native.js'

import type { GraphQueryNative } from '../query/graph-query-native.js'

function isGraphQueryNative(value: unknown): value is GraphQueryNative {
  return (
    typeof value === 'object' &&
    value !== null &&
    'version' in value &&
    typeof value.version === 'function' &&
    'queryRules' in value &&
    typeof value.queryRules === 'function' &&
    'NativeSpec' in value &&
    typeof value.NativeSpec === 'function' &&
    'NativeStore' in value &&
    typeof value.NativeStore === 'function' &&
    'NativeEngine' in value &&
    typeof value.NativeEngine === 'function' &&
    'coreProblemsOf' in value &&
    typeof value.coreProblemsOf === 'function' &&
    'checkText' in value &&
    typeof value.checkText === 'function' &&
    'recordsOf' in value &&
    typeof value.recordsOf === 'function' &&
    'NativeLockfileWorkspace' in value &&
    typeof value.NativeLockfileWorkspace === 'function' &&
    'NativeLockfileWriter' in value &&
    typeof value.NativeLockfileWriter === 'function' &&
    'singleMemberGraphOf' in value &&
    typeof value.singleMemberGraphOf === 'function' &&
    'extensionProblemsOf' in value &&
    typeof value.extensionProblemsOf === 'function' &&
    'documentOverlaysOf' in value &&
    typeof value.documentOverlaysOf === 'function' &&
    'NativeRegistry' in value &&
    typeof value.NativeRegistry === 'function' &&
    'NativeHeld' in value &&
    typeof value.NativeHeld === 'function'
  )
}

/** Loads the engine at `path`, refusing one of another version. */
export function loadGraphQueryNative(path: string): GraphQueryNative {
  const loaded: unknown = createRequire(import.meta.url)(resolve(path))
  if (!isGraphQueryNative(loaded)) {
    throw new Error(`${path} is no micro-sbom native build`)
  }
  const version = loaded.version()
  if (version !== GRAPH_QUERY_NATIVE_VERSION) {
    throw new Error(`${path} is native ${version}, not ${GRAPH_QUERY_NATIVE_VERSION}`)
  }
  return loaded
}
