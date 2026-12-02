/* Direct visits to the standalone BTC app go to the aggregate desktop. */
(function () {
  'use strict';
  if (window.self !== window.top || window.location.hostname !== 'susiemay.github.io') return;
  window.location.replace('https://susiemay.github.io/A/');
})();
