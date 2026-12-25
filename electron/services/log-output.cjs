"use strict";

// When stdout / stderr are pipes, whatever launched the app can close its end
// while the app keeps running. Node then reports EPIPE on the stream, after the
// console call has returned, and Electron shows an unhandled one in an error
// dialog for nearly every log line. Nobody is reading the log any more, so that
// error, and no other, is dropped. (Finder and the Dock give us /dev/null.)
const ignoreClosedLogOutput = (streams = [process.stdout, process.stderr]) => {
  for (const stream of streams) {
    stream.on("error", (error) => {
      if (error?.code !== "EPIPE") throw error;
    });
  }
};

module.exports = { ignoreClosedLogOutput };
