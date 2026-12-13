// Imported first by index.js. Decoding, encoding, filtering and network reads all run on libuv's
// thread pool (node-av async calls); the default of 4 threads is tight when two inputs block on
// network reads. Must be set before the pool starts, i.e. before any other module does I/O work.
if (!process.env.UV_THREADPOOL_SIZE) process.env.UV_THREADPOOL_SIZE = '8';
