/*
 * Um pedido so' para o que varios scripts do painel querem ao mesmo tempo.
 *
 * A lista de funis era pedida pela ordem, pelo menu e pelos relatorios em cada carga, e custa
 * ate' 3 s no Chatwoot quando a pagina toda carrega junto. Aqui o pedido em andamento e' dividido
 * e a resposta vale por alguns segundos. Quem recebe nao pode alterar o objeto.
 */
(function () {
  'use strict';
  if (window.__p12Rede) return;
  var guardado = {};

  function pegar(caminho, cabecalhos, vidaMs) {
    var chave = ((cabecalhos && cabecalhos.uid) || '') + '|' + caminho;
    var g = guardado[chave];
    if (g && (g.pendente || Date.now() - g.t < vidaMs)) return g.p;
    g = guardado[chave] = { t: Date.now(), pendente: true };
    g.p = fetch(caminho, { headers: cabecalhos }).then(function (r) {
      if (r.ok) return r.json();
      var e = new Error('HTTP ' + r.status);
      e.status = r.status;
      throw e;
    });
    g.p.then(
      function () {
        g.pendente = false;
        g.t = Date.now();
      },
      function () {
        // erro nao fica guardado: o proximo tenta de novo
        if (guardado[chave] === g) delete guardado[chave];
      },
    );
    return g.p;
  }

  window.__p12Rede = { pegar: pegar };
})();
