export type { AttachOptions, AttachStream } from "./attach.ts";
export { decodeBase64 } from "./base64.ts";
export type { ChannelEnd } from "./channel.ts";
export {
  type ExecOptions,
  HcConnection,
  type RunOptions,
  type StoredDocument,
  type Transport,
  type TransportReceiver,
} from "./connection.ts";
export { DisconnectedError, HcError, ProtocolError } from "./errors.ts";
export type { CoreEvent, DocumentEvent, TerminalEvent } from "./events.ts";
export {
  type AbsolutePath,
  FileError,
  type Call,
  capped,
  type FilePlace,
  type FileProblem,
  fetchRemoteFile,
  fileName,
  type FolderEntry,
  type FolderListing,
  type HttpUrl,
  inFolder,
  listEntries,
  listFolder,
  MAX_FOLDER_ENTRIES,
  MAX_READ_BYTES,
  MAX_EXEC_BYTES,
  parentFolder,
  type Ran,
  type ReadOptions,
  readAbsolutePath,
  readFile,
  readHttpUrl,
  readText,
  resolveRelativePath,
  run,
  sortEntries,
  stampOf,
} from "./file.ts";
export { type CloseReason, type Display, encodeFrame, type Frame, FrameDecoder } from "./frame.ts";
export {
  type Change,
  type Commit,
  type CommitHash,
  type CommitInfo,
  type Diff,
  type DiffAt,
  findRepo,
  GitError,
  type GitProblem,
  type Mark,
  markOf,
  MAX_COMMITS,
  MAX_WORK_CHANGES,
  readCommit,
  readDiff,
  readLog,
  readTips,
  readWork,
  readWorkHead,
  type RefName,
  type Tips,
  type Work,
  type WorkHead,
  type WorkStatus,
} from "./git.ts";
export {
  LAYOUT_DOCUMENT,
  type LayoutNode,
  type LayoutPane,
  type NodeSize,
  type PaneContent,
  readLayout,
  type Space,
  type Split,
  type Stack,
  type Tab,
} from "./layout.ts";
export type { AddedMachine, Core, ExecResult, Hello, Terminal } from "./model.ts";
export { MAX_PUT_BYTES, type PutOptions } from "./put.ts";
export type { FileViewerKind, Viewer } from "./viewer.ts";
