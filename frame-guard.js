/* Restricts framed rendering to A and marks the BTC view for iframe CSS. */
(function () {
  'use strict';

  var allowedParents = ['https://susiemay.github.io', 'http://localhost', 'http://127.0.0.1'];
  if (window.self === window.top) return;

  document.documentElement.classList.add('in-frame');
  var ancestors = window.location.ancestorOrigins;
  if (!ancestors || !ancestors.length) return;

  function allowed(origin) {
    return allowedParents.some(function (base) {
      return origin === base || origin.indexOf(base + ':') === 0;
    });
  }

  for (var i = 0; i < ancestors.length; i++) {
    if (!allowed(ancestors[i])) {
      window.stop();
      document.documentElement.textContent = '';
      var body = document.createElement('body');
      body.textContent = 'Ta strona może być wyświetlana tylko w pulpicie A.';
      document.documentElement.appendChild(body);
      return;
    }
  }
})();
