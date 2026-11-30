// utils/catchAsync.js
// Controller er try/catch bar bar likhte hobe na. Shob error ekhane handle hoy.
module.exports = (fn) => (req, res) =>
  fn(req, res).catch((err) => {
    console.error(err);

    // Keep duplicate-key errors distinct from an existing user account.
    if (err.code === 11000) {
      const field = Object.keys(err.keyPattern || err.keyValue || {})[0];
      return res.error(
        409,
        field
          ? `A record with this ${field} already exists.`
          : 'A record with this value already exists.',
      );
    }

    // Mongoose validation error (jemon invalid role, choto password)
    if (err.name === 'ValidationError') {
      const msg = Object.values(err.errors)
        .map((e) => e.message)
        .join(', ');
      return res.error(400, msg);
    }

    return res.error(500, 'Internal Server Error, Please try again.');
  });
