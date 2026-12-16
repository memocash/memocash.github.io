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
        "  <div class='graph-try-result' style='display:none'>" +
        "    <div class='graph-try-tools'>" +
        "      <button type='button' class='btn btn-default btn-xs graph-try-copy'>Copy</button>" +
        "      <button type='button' class='btn btn-default btn-xs graph-try-collapse'>Collapse all</button>" +
        "      <button type='button' class='btn btn-default btn-xs graph-try-expand'>Expand all</button>" +
        "      <span class='text-muted graph-try-copy-status' role='status'></span>" +
        "    </div>" +
        "    <pre><code class='hljs'></code></pre>" +
        "  </div>" +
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

    /**
     * Builds a collapsible view of a JSON value. Its text is exactly JSON.stringify(value, null, 2), so
     * selecting and copying it gives valid JSON; toggles and collapsed summaries carry no text of their own.
     * @param {*} value
     * @param {string} indent - Indentation of the line the value starts on.
     * @param {string} name - What the toggle controls, for its accessible name.
     * @returns {Array} Nodes to append: a toggle when the value has children, then the value. The toggle holds
     *     its node as data and its nesting depth as an attribute, so neither has to be searched for.
     */
    function jsonNodes(value, indent, name) {
        if (value === null || typeof value !== "object") {
            var type = value === null || typeof value === "boolean" ? "literal" : typeof value;
            return [$("<span>").addClass("hljs-" + type).text(JSON.stringify(value))[0]];
        }
        var isArray = $.isArray(value);
        var keys = isArray ? value : Object.keys(value);
        if (!keys.length) {
            return [document.createTextNode(isArray ? "[]" : "{}")];
        }
        var $children = $("<span class='graph-json-children'>");
        for (var i = 0; i < keys.length; i++) {
            $children.append(document.createTextNode("\n" + indent + "  "));
            var child = jsonNodes(isArray ? value[i] : value[keys[i]], indent + "  ", isArray ? "item " + i : keys[i]);
            // The toggle goes ahead of the key, over the indentation.
            if (child.length > 1) {
                $children.append(child.shift());
            }
            if (!isArray) {
                $children.append($("<span class='hljs-attr'>").text(JSON.stringify(keys[i])), ": ");
            }
            $children.append(child, i < keys.length - 1 ? "," : "");
        }
        $children.append(document.createTextNode("\n" + indent));
        var summary = keys.length + (isArray ? " item" : " key") + (keys.length === 1 ? "" : "s");
        var $node = $("<span class='graph-json-node'>").append(
            isArray ? "[" : "{",
            $children,
            $("<span class='graph-json-summary'>").attr("data-summary", summary),
            isArray ? "]" : "}");
        var $toggle = $("<button type='button' class='graph-json-toggle' aria-expanded='true'>")
            .attr({"aria-label": "Toggle " + name, "data-depth": indent.length / 2})
            .data("node", $node);
        return [$toggle[0], $node[0]];
    }

    /**
     * @param {jQuery} $toggles
     * @param {boolean} collapsed
     */
    function setCollapsed($toggles, collapsed) {
        $toggles.attr("aria-expanded", String(!collapsed)).each(function () {
            $(this).data("node").toggleClass("graph-json-collapsed", collapsed);
        });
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
        var $code = $result.find("code");
        var $copyStatus = $el.find(".graph-try-copy-status");
        var copyTimer;
        // Bumped whenever the shown result changes or a copy starts, so an earlier copy's outcome is ignored.
        var copyRevision = 0;
        // Full text of each JSON value on show, newest first, for Copy.
        var raw = [];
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
            clearCopyStatus();
            $result.hide();
        }

        function clearCopyStatus() {
            copyRevision++;
            clearTimeout(copyTimer);
            $copyStatus.text("");
        }

        function showText(text) {
            clearCopyStatus();
            raw = [];
            $code.text(text);
            $result.removeClass("graph-try-has-json").show();
        }

        /**
         * @param {*} value
         * @param {boolean=} prepend - Add above the values already shown instead of replacing them.
         * @returns {number} How many values are shown.
         */
        function showJson(value, prepend) {
            clearCopyStatus();
            if (!prepend || !raw.length) {
                raw = [];
                $code.empty();
            }
            raw.unshift(JSON.stringify(value, null, 2));
            raw.length = Math.min(raw.length, MaxEvents);
            $code.prepend($("<div class='graph-json-value'>").append(jsonNodes(value, "", "response")));
            $code.children().slice(MaxEvents).remove();
            $result.addClass("graph-try-has-json").show();
            return raw.length;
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
                showText("Variables are not valid JSON: " + e.message);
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
                        showJson(xhr.responseJSON);
                    } else {
                        showText(xhr.responseText || "No response from " + GraphHttpUrl);
                    }
                }
            });
        }

        function subscribe(payload) {
            var socket = ws = new WebSocket(GraphWsUrl, "graphql-transport-ws");
            $run.text("Stop");
            $status.text("Connecting...");
            showText("");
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
                        showText("Waiting for events...");
                        break;
                    case "next":
                    case "error":
                        // Newest first.
                        var count = showJson(msg.payload, true);
                        if (msg.type === "next") {
                            $status.text("Listening · " + count + " event" + (count === 1 ? "" : "s"));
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
        $result.on("click", ".graph-json-toggle", function () {
            setCollapsed($(this), $(this).attr("aria-expanded") === "true");
        });
        // Collapse all keeps the response, its "data" and each field under it open, so the results stay listed.
        $el.find(".graph-try-collapse").click(function () {
            setCollapsed($code.find(".graph-json-toggle").filter(function () {
                return $(this).attr("data-depth") >= 3;
            }), true);
        });
        $el.find(".graph-try-expand").click(function () {
            setCollapsed($code.find(".graph-json-toggle"), false);
        });
        // Copies the whole response, including anything collapsed.
        $el.find(".graph-try-copy").click(function () {
            clearCopyStatus();
            var revision = copyRevision;
            var done = function (message) {
                if (revision !== copyRevision) {
                    return;
                }
                $copyStatus.text(message);
                copyTimer = setTimeout(clearCopyStatus, message === "Copied" ? 1500 : 8000);
            };
            var failed = function () {
                done("Copy failed. Expand all and select the response.");
            };
            try {
                navigator.clipboard.writeText(raw.join("\n\n")).then(function () {
                    done("Copied");
                }, failed);
            } catch (e) {
                // No clipboard API, as on a page not served over HTTPS.
                failed();
            }
        });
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
