// Bind the managed BambuBoard HTTP server to this PC.
const net = require('node:net');
const listen = net.Server.prototype.listen;
net.Server.prototype.listen = function (...args) {
  if (String(args[0]) === process.env.PORT && args[1] === '0.0.0.0') args[1] = '127.0.0.1';
  return listen.apply(this, args);
};
