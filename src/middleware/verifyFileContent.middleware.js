const { detectFileType } = require('../utils/fileType');

// Use after multer (.single or .fields): rejects any file whose content is not one
// of the allowed types.
const verifyFileContent = (allowed, message) => (req, res, next) => {
  const files = req.file ? [req.file] : Object.values(req.files || {}).flat();
  if (files.some((f) => !allowed.includes(detectFileType(f.buffer)))) {
    return res.status(400).json({ error: message });
  }
  next();
};

const verifyImage = verifyFileContent(['jpg', 'png', 'webp'], 'Only JPEG, PNG, and WebP images are allowed.');
const verifyDocument = verifyFileContent(['pdf', 'jpg', 'png'], 'Only PDF, JPEG, and PNG files are allowed.');

module.exports = { verifyImage, verifyDocument };
