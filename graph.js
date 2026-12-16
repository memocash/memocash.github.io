// Turns each <pre class="graph-try"> on the Graph page into an editable example that runs against graph.cash.
(function () {
    var GraphHttpUrl = "https://graph.cash/graphql";
    var GraphWsUrl = "wss://graph.cash/graphql";
    var MaxEvents = 50;
    // The server drops connections that are idle for 60 seconds.
    var PingInterval = 25000;

    // highlight.js 9 has no GraphQL grammar, so register a small one for this page.
    hljs.registerLanguage("graphql", function (hljs) {
        return {
            keywords: {
                keyword: "query mutation subscription fragment on type input interface union enum scalar schema " +
                    "directive extend implements",
                literal: "true false null"
            },
            contains: [
                hljs.HASH_COMMENT_MODE,
                hljs.QUOTE_STRING_MODE,
                hljs.NUMBER_MODE,
                {className: "variable", begin: /\$[A-Za-z_]\w*/},
                {className: "attr", begin: /[A-Za-z_]\w*(?=\s*:)/},
                {className: "type", begin: /\b[A-Z]\w*/}
            ]
        };
    });

    // Editors are a transparent textarea over a highlighted <pre> of the same text.
    var Editor = function (name, language) {
        return "" +
            "<div class='graph-try-editor'>" +
            "  <pre aria-hidden='true'><code class='language-" + language + "'></code></pre>" +
            "  <textarea class='form-control graph-try-" + name + "' spellcheck='false'></textarea>" +
            "</div>";
    };

    var Template = "" +
        "<div class='graph-try'>" +
        "  <div class='row'>" +
        "    <div class='col-md-7'>" +
        "      <label>Query</label>" +
        Editor("query", "graphql") +
        "    </div>" +
        "    <div class='col-md-5'>" +
        "      <label>Variables</label>" +
        Editor("variables", "json") +
        "    </div>" +
        "  </div>" +
        "  <div class='graph-try-actions'>" +
        "    <button type='button' class='btn btn-primary btn-sm graph-try-run'>Run</button>" +
        "    <button type='button' class='btn btn-default btn-sm graph-try-reset'>Reset</button>" +
        "    <span class='text-muted graph-try-status'></span>" +
        "  </div>" +
        "  <pre class='graph-try-result' style='display:none'><code class='language-json'></code></pre>" +
        "</div>";

    function highlight($textarea) {
        // Trailing newline keeps the last line's height when it is empty.
        var $code = $textarea.siblings("pre").find("code").text($textarea.val() + "\n");
        hljs.highlightBlock($code[0]);
        $code.css("transform", "translate(" + -$textarea.scrollLeft() + "px, " + -$textarea.scrollTop() + "px)");
    }

    /**
     * Whether the operation a document would run is a subscription. Comments, strings and fragment
     * definitions ahead of the operation are skipped.
     * @param {string} query
     * @returns {boolean}
     */
    function isSubscription(query) {
        var tokens = query
            .replace(/"""[\s\S]*?"""|"(?:\\.|[^"\\\n])*"|#[^\n]*/g, " ")
            .match(/[A-Za-z_]\w*|[{}]/g) || [];
        var inFragment = false;
        var depth = 0;
        for (var i = 0; i < tokens.length; i++) {
            var token = tokens[i];
            if (inFragment) {
                if (token === "{") {
                    depth++;
                } else if (token === "}" && --depth === 0) {
                    inFragment = false;
                }
            } else if (token === "fragment") {
                inFragment = true;
            } else {
                // First token of the operation: its type, or "{" for a shorthand query.
                return token === "subscription";
            }
        }
        return false;
    }

    var widgetCount = 0;

    function setup($pre) {
        var query = $pre.text();
        var variables = JSON.stringify($pre.data("variables") || {}, null, 2);
        var rows = query.split("\n").length;

        var $el = $(Template);
        // Tie each visible label to its editor.
        var widgetId = "graph-try-" + (++widgetCount);
        $el.find("label").each(function () {
            var $textarea = $(this).next().find("textarea");
            var id = widgetId + ($textarea.hasClass("graph-try-query") ? "-query" : "-variables");
            $(this).attr("for", id);
            $textarea.attr("id", id);
        });
        var $query = $el.find(".graph-try-query").attr("rows", rows);
        var $variables = $el.find(".graph-try-variables").attr("rows", rows);
        var $run = $el.find(".graph-try-run");
        var $status = $el.find(".graph-try-status");
        var $result = $el.find(".graph-try-result");
        var ws;
        var pingTimer;
        // Bumped by every Run and Reset so a response from an earlier run is ignored.
        var generation = 0;

        function reset() {
            generation++;
            stop();
            $query.val(query);
            $variables.val(variables);
            highlight($query);
            highlight($variables);
            $status.text("");
            $result.hide();
        }

        function show(text) {
            var $code = $result.show().find("code").text(text);
            hljs.highlightBlock($code[0]);
        }

        function stop() {
            if (ws) {
                clearInterval(pingTimer);
                ws.onmessage = null;
                ws.onclose = null;
                ws.close();
                ws = null;
                $run.text("Run");
                $status.text("Stopped");
            }
        }

        function run() {
            generation++;
            if (ws) {
                stop();
                return;
            }
            var payload = {query: $query.val()};
            try {
                payload.variables = $.trim($variables.val()) ? JSON.parse($variables.val()) : {};
            } catch (e) {
                $status.text("");
                show("Variables are not valid JSON: " + e.message);
                return;
            }
            if (isSubscription(payload.query)) {
                subscribe(payload);
            } else {
                request(payload);
            }
        }

        function request(payload) {
            var start = Date.now();
            var current = generation;
            $status.text("Running...");
            $.ajax({
                url: GraphHttpUrl,
                method: "POST",
                contentType: "application/json",
                data: JSON.stringify(payload),
                complete: function (xhr) {
                    if (current !== generation) {
                        return;
                    }
                    $status.text((xhr.status || "Request failed") + " · " + (Date.now() - start) + " ms");
                    if (xhr.responseJSON) {
                        show(JSON.stringify(xhr.responseJSON, null, 2));
                    } else {
                        show(xhr.responseText || "No response from " + GraphHttpUrl);
                    }
                }
            });
        }

        function subscribe(payload) {
            var events = [];
            var socket = ws = new WebSocket(GraphWsUrl, "graphql-transport-ws");
            $run.text("Stop");
            $status.text("Connecting...");
            show("");
            socket.onopen = function () {
                socket.send(JSON.stringify({type: "connection_init"}));
            };
            socket.onmessage = function (event) {
                var msg = JSON.parse(event.data);
                switch (msg.type) {
                    case "connection_ack":
                        socket.send(JSON.stringify({id: "1", type: "subscribe", payload: payload}));
                        pingTimer = setInterval(function () {
                            socket.send(JSON.stringify({type: "ping"}));
                        }, PingInterval);
                        $status.text("Listening · 0 events");
                        show("Waiting for events...");
                        break;
                    case "next":
                    case "error":
                        // Newest first.
                        events.unshift(JSON.stringify(msg.payload, null, 2));
                        events.length = Math.min(events.length, MaxEvents);
                        show(events.join("\n\n"));
                        if (msg.type === "next") {
                            $status.text("Listening · " + events.length + " event" + (events.length === 1 ? "" : "s"));
                            break;
                        }
                    // An error ends the subscription, same as complete.
                    case "complete":
                        stop();
                        break;
                    case "ping":
                        socket.send(JSON.stringify({type: "pong"}));
                        break;
                }
            };
            socket.onclose = function (event) {
                clearInterval(pingTimer);
                ws = null;
                $run.text("Run");
                $status.text("Disconnected" + (event.reason ? " · " + event.reason : ""));
            };
        }

        $run.click(run);
        $el.find(".graph-try-reset").click(reset);
        $query.add($variables).keydown(function (e) {
            if ((e.ctrlKey || e.metaKey) && e.key === "Enter") {
                run();
            }
        }).on("input scroll", function () {
            highlight($(this));
        });
        reset();
        $pre.replaceWith($el);
    }

    $(function () {
        $("pre.graph-try").each(function () {
            setup($(this));
        });
    });
})();
