const express = require('express');
const {
  listReleases,
  uploadRelease,
  updateSerials
} = require('../server/targetedReleasesController');

const router = express.Router();
router.get('/', listReleases);
router.post('/', uploadRelease);
router.patch('/:id/serials', updateSerials);

module.exports = router;
