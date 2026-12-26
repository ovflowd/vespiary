/** Linux mode bits, socket flags and seccomp return values. */
export const S_ISUID = 0o4000;
export const S_ISVTX = 0o1000;
/** What the group needs to change the entries of a folder. */
export const GROUP_CHANGES = 0o030;
/** The same for everybody else. */
export const OTHERS_CHANGE = 0o003;
/** `O_CREAT | O_TMPFILE` */
export const CREATES = 0o20000100;
export const DONE_NOTHING = 0x00050000;
export const EPERM = 0x00050001;
export const ENOSYS = 0x00050026;
export const ALLOW = 0x7fff0000;
/** Every flag of `clone` that makes a namespace. */
export const NAMESPACES = 0x7e020000;
export const AF_UNIX = 1;
export const SOCK_SEQPACKET = 5;
export const SOCK_TYPE = 0xf;

/** Variables with a proxy or the certificates to trust. */
export const NETWORK_ENV = [
  'HTTP_PROXY',
  'HTTPS_PROXY',
  'NO_PROXY',
  'http_proxy',
  'https_proxy',
  'no_proxy',
  'NODE_USE_ENV_PROXY',
  'NODE_EXTRA_CA_CERTS',
  'SSL_CERT_FILE',
  'SSL_CERT_DIR',
];

/** Variables and settings that name a file, and those that name folders. */
export const CERTIFICATE_FILE_SETTING =
  /^(?:NODE_EXTRA_CA_CERTS|SSL_CERT_FILE|http\..*sslcainfo)$/;
export const CERTIFICATE_FOLDER_SETTING =
  /^(?:SSL_CERT_DIR|http\..*sslcapath)$/;

/** How certificates are named. In a folder, these come first, and only these
 * lose the write access of others. */
export const CERTIFICATE_NAME = /\.(?:pem|crt|cert?)$|^[\da-f]{8}\.\d+$/i;
export const CERTIFICATES =
  /-----BEGIN ((?:TRUSTED |X509 )?CERTIFICATE)-----[ \t\r\n]*[A-Za-z\d+/][A-Za-z\d+/= \t\r\n]*-----END \1-----/g;

/** Those of all public authorities take up about 250 KiB. */
export const MAX_CERTIFICATE_BYTES = 4 * 1024 * 1024;

/** Nothing is there in a jail, unlike at a path that was refused. */
export const NOWHERE = '/nonexistent';

/** How many reasons one setting gives. */
export const REASONS_MAX = 10;

/** So many entries of a folder are listed. The system's has about 450. */
export const ENTRIES_MAX = 50_000;

/** So many files are read. With more others than that, the rest is left. */
export const FILES_MAX = 1000;

/** How long the copy of a folder is used again: a push asks Git several times. */
export const CERTIFICATE_COPY_FRESH_MS = 5000;
