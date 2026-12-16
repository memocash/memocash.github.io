// Regression checks for the runnable examples on the Graph page, with mocked transports and timers.
//
// The site has no build step, so the dependencies are not vendored. Install them outside the repo and run:
//
//   dir=$(mktemp -d) && npm install --prefix "$dir" jsdom@24 jquery@3.3.1 highlight.js@9.18.1
//   NODE_PATH="$dir/node_modules" node test/graph.test.js

var assert = require("assert");
var fs = require("fs");
var path = require("path");

var root = path.join(__dirname, "..");
var read = function (file) {
    return fs.readFileSync(path.join(root, file), "utf8");
};

var w = new (require("jsdom").JSDOM)(
    "<style>" + read("doc.css") + "</style>" + read("graph.html"), {runScripts: "outside-only"}).window;
var $ = w.$ = require("jquery")(w);
w.hljs = require("highlight.js");

// Mocked transports and clock.
var pending = [];
$.ajax = function (options) {
    pending.push(options.complete);
};
var sockets = [];
var MockSocket = function () {
    this.sent = [];
    sockets.push(this);
};
MockSocket.prototype.send = function (data) {
    this.sent.push(JSON.parse(data));
};
MockSocket.prototype.close = function () {
    this.closed = true;
};
MockSocket.prototype.receive = function (msg) {
    this.onmessage({data: JSON.stringify(msg)});
};
var intervals = {};
var nextInterval = 1;
var setIntervalMock = function (fn) {
    intervals[nextInterval] = fn;
    return nextInterval++;
};
var clearIntervalMock = function (id) {
    delete intervals[id];
};
var tick = function () {
    Object.keys(intervals).forEach(function (id) {
        intervals[id]();
    });
};
w.WebSocket = MockSocket;
w.setInterval = setIntervalMock;
w.clearInterval = clearIntervalMock;

// Clipboard mock: writes settle at once ("ok" or "reject") or wait for the test to settle them ("defer").
var copied = null;
var clipboardMode = "ok";
var copies = [];
Object.defineProperty(w.navigator, "clipboard", {
    value: {
        writeText: function (text) {
            copied = text;
            var copy = {};
            copies.push(copy);
            return {
                then: function (ok, fail) {
                    copy.ok = ok;
                    copy.fail = function () {
                        fail(new Error("denied"));
                    };
                    if (clipboardMode === "ok") {
                        copy.ok();
                    } else if (clipboardMode === "reject") {
                        copy.fail();
                    }
                }
            };
        }
    }
});

var tests = [];
var test = function (name, fn) {
    tests.push({name: name, fn: fn});
};

w.eval(read("graph.js"));

$(function () {
    var $widget = $("div.graph-try").first();
    var $query = $widget.find(".graph-try-query");
    var $status = $widget.find(".graph-try-status");
    var $result = $widget.find(".graph-try-result");
    var run = function (query) {
        if (query !== undefined) {
            $query.val(query);
        }
        $widget.find(".graph-try-run").click();
    };
    var reset = function () {
        $widget.find(".graph-try-reset").click();
        pending = [];
        sockets = [];
    };
    var transport = function (query) {
        reset();
        run(query);
        assert.strictEqual(pending.length + sockets.length, 1, "exactly one request");
        return sockets.length ? "ws" : "http";
    };

    test("a response arriving after Reset is ignored", function () {
        reset();
        run();
        var late = pending[0];
        $widget.find(".graph-try-reset").click();
        late({status: 200, responseJSON: {old: true}});
        assert.strictEqual($result.css("display"), "none");
        assert.strictEqual($status.text(), "");
    });

    test("an earlier request finishing last does not replace the newer result", function () {
        reset();
        run();
        run();
        pending[1]({status: 200, responseJSON: {run: "second"}});
        pending[0]({status: 200, responseJSON: {run: "first"}});
        assert.ok(/second/.test($result.text()));
        assert.ok(!/first/.test($result.text()));
    });

    test("a pending request does not disturb a subscription started after it", function () {
        reset();
        run("{ block_newest { height } }");
        run("subscription { blocks { height } }");
        sockets[0].receive({type: "connection_ack"});
        pending[0]({status: 200, responseJSON: {old: true}});
        assert.ok(/^Listening/.test($status.text()));
        assert.ok(!/old/.test($result.text()));
    });

    test("subscriptions are detected past comments and fragments", function () {
        assert.strictEqual(transport("subscription { blocks { height } }"), "ws");
        assert.strictEqual(transport("# Watch blocks\nsubscription { blocks { height } }"), "ws");
        assert.strictEqual(transport(
            "fragment F on Block { height nested { hash } }\nsubscription Blocks { blocks { ...F } }"), "ws");
        assert.strictEqual(transport("  \n subscription Watch($h: [Hash!]) { posts(hashes: $h) { text } }"), "ws");
    });

    test("queries and mutations that only mention subscription use HTTP", function () {
        assert.strictEqual(transport("# not a subscription\n{ block_newest { height } }"), "http");
        assert.strictEqual(transport("query Q { block_newest { height } } # subscription"), "http");
        assert.strictEqual(transport("{ room(name: \"subscription\") { name } }"), "http");
        assert.strictEqual(transport("{ room(name: \"# \") { name } }\nsubscription S { blocks { height } }"), "http");
        assert.strictEqual(transport("fragment subscription on Block { height }\n{ block_newest { ...subscription } }"),
            "http");
        assert.strictEqual(transport("mutation Broadcast($raw: String!) { broadcast(raw: $raw) }"), "http");
    });

    test("a subscription error stays visible, stops the keepalive and allows another Run", function () {
        reset();
        run("subscription { blocks { height } }");
        var socket = sockets[0];
        socket.receive({type: "connection_ack"});
        assert.strictEqual(Object.keys(intervals).length, 1);
        tick();
        assert.deepStrictEqual(socket.sent[socket.sent.length - 1], {type: "ping"});
        socket.receive({type: "error", id: "1", payload: [{message: "boom"}]});
        assert.ok(/boom/.test($result.text()));
        assert.notStrictEqual($result.css("display"), "none");
        assert.strictEqual(Object.keys(intervals).length, 0);
        assert.ok(socket.closed);
        assert.strictEqual($widget.find(".graph-try-run").text(), "Run");
        run();
        assert.strictEqual(sockets.length, 2);
    });

    test("the documented connection snippet stops pinging after close", function () {
        reset();
        var code = $("code.language-javascript").filter(function () {
            return /new WebSocket/.test($(this).text());
        }).text();
        new Function("WebSocket", "setInterval", "clearInterval", "console", code)(
            MockSocket, setIntervalMock, clearIntervalMock, {log: function () {}});
        var socket = sockets[0];
        socket.onopen();
        socket.receive({type: "connection_ack"});
        tick();
        var sent = socket.sent.length;
        assert.deepStrictEqual(socket.sent[sent - 1], {type: "ping"});
        socket.onclose();
        tick();
        assert.strictEqual(socket.sent.length, sent);
        assert.strictEqual(Object.keys(intervals).length, 0);
    });

    test("every editor is named by the label in its own widget", function () {
        var ids = {};
        var $widgets = $("div.graph-try");
        assert.strictEqual($widgets.length, 9);
        $widgets.each(function () {
            var widget = this;
            var $labels = $(widget).find("label");
            var $textareas = $(widget).find("textarea");
            assert.strictEqual($textareas.length, 2);
            assert.strictEqual($labels.filter(":contains(Query)")[0].control, $(widget).find(".graph-try-query")[0]);
            assert.strictEqual($labels.filter(":contains(Variables)")[0].control,
                $(widget).find(".graph-try-variables")[0]);
            $textareas.each(function () {
                assert.strictEqual(this.labels.length, 1);
                assert.ok(!ids[this.id], "duplicate id " + this.id);
                ids[this.id] = true;
                assert.strictEqual($(this).siblings("pre").attr("aria-hidden"), "true");
            });
        });
        assert.strictEqual(Object.keys(ids).length, 18);
    });

    test("every heading permalink has a unique target, a name and stays in the tab order", function () {
        var $links = $("h2 a.anchor-link, h3 a.anchor-link");
        assert.strictEqual($links.length, 16);
        assert.strictEqual($("h3 a.anchor-link").length, 10);
        $links.each(function () {
            var $heading = $(this).parent();
            var $targets = $(w.document.querySelectorAll(this.hash));
            assert.strictEqual($targets.length, 1, this.hash + " targets");
            assert.strictEqual($targets.next()[0], $heading[0], this.hash + " sits before its heading");
            assert.strictEqual($(this).attr("aria-label"), "Link to " + $.trim($heading.text()));
            assert.strictEqual($(this).find(".glyphicon").attr("aria-hidden"), "true");
            // visibility: hidden would drop the link from the tab order.
            assert.strictEqual(w.getComputedStyle(this).visibility, "visible", this.hash + " visibility");
        });
    });

    var Sample = {
        data: {
            posts: [
                {tx_hash: "aa", text: "say \"hi\"\n{not: json}", likes: [], room: null, tip: 1.5, ok: true},
                {tx_hash: "bb", lock: {profile: {}}}
            ]
        }
    };
    var respond = function (json) {
        reset();
        run("{ block_newest { height } }");
        pending[0]({status: 200, responseJSON: json});
    };
    var $code = $result.find("code");

    test("the response view's text is exactly the pretty-printed JSON", function () {
        respond(Sample);
        assert.strictEqual($code.text(), JSON.stringify(Sample, null, 2));
        assert.deepStrictEqual(JSON.parse($code.text()), Sample);
        respond({errors: [{message: "boom"}], data: null});
        assert.strictEqual($code.text(), JSON.stringify({errors: [{message: "boom"}], data: null}, null, 2));
    });

    test("each level with children collapses and expands on its own", function () {
        respond(Sample);
        var $toggles = $code.find(".graph-json-toggle");
        // response, data, posts, two posts, lock: empty and scalar values get no toggle.
        assert.strictEqual($toggles.length, 6);
        var $posts = $toggles.filter("[aria-label='Toggle posts']");
        var $node = $posts.data("node");
        assert.strictEqual($node.find("> .graph-json-summary").attr("data-summary"), "2 items");
        $posts.click();
        assert.strictEqual($posts.attr("aria-expanded"), "false");
        assert.ok($node.hasClass("graph-json-collapsed"));
        assert.strictEqual(w.getComputedStyle($node.find("> .graph-json-children")[0]).display, "none");
        assert.strictEqual($code.find(".graph-json-collapsed").length, 1);
        $posts.click();
        assert.strictEqual($posts.attr("aria-expanded"), "true");
        assert.strictEqual($code.find(".graph-json-collapsed").length, 0);
    });

    test("Collapse all leaves the top three levels open and Expand all restores everything", function () {
        respond(Sample);
        $widget.find(".graph-try-collapse").click();
        // The two posts and the lock inside one of them; response, data and posts stay open.
        assert.strictEqual($code.find(".graph-json-collapsed").length, 3);
        assert.strictEqual($code.find("[aria-label='Toggle posts']").attr("aria-expanded"), "true");
        assert.strictEqual($code.find("[aria-label='Toggle item 0']").attr("aria-expanded"), "false");
        $widget.find(".graph-try-expand").click();
        assert.strictEqual($code.find(".graph-json-collapsed").length, 0);
        assert.strictEqual($code.find("[aria-expanded='false']").length, 0);
    });

    test("Copy gives the whole response even when parts are collapsed", function () {
        respond(Sample);
        $widget.find(".graph-try-collapse").click();
        copied = null;
        $widget.find(".graph-try-copy").click();
        assert.strictEqual(copied, JSON.stringify(Sample, null, 2));
    });

    test("the response tools show only for JSON results", function () {
        var $tools = $widget.find(".graph-try-tools");
        respond(Sample);
        assert.strictEqual(w.getComputedStyle($tools[0]).display, "block");
        reset();
        $widget.find(".graph-try-variables").val("{oops");
        run();
        assert.ok(/not valid JSON/.test($code.text()));
        assert.strictEqual(w.getComputedStyle($tools[0]).display, "none");
        $widget.find(".graph-try-reset").click();
    });

    test("subscription events stack newest first and keep what was collapsed", function () {
        reset();
        run("subscription { blocks { height } }");
        var socket = sockets[0];
        socket.receive({type: "connection_ack"});
        assert.strictEqual($code.text(), "Waiting for events...");
        var first = {data: {blocks: {height: 1}}};
        var second = {data: {blocks: {height: 2}}};
        socket.receive({type: "next", id: "1", payload: first});
        assert.strictEqual($code.text(), JSON.stringify(first, null, 2));
        $code.find("[aria-label='Toggle blocks']").click();
        socket.receive({type: "next", id: "1", payload: second});
        var $values = $code.find("> .graph-json-value");
        assert.strictEqual($values.length, 2);
        assert.strictEqual($values.eq(0).text(), JSON.stringify(second, null, 2));
        assert.strictEqual($values.eq(0).find(".graph-json-collapsed").length, 0);
        assert.strictEqual($values.eq(1).find(".graph-json-collapsed").length, 1);
        assert.strictEqual($status.text(), "Listening \u00b7 2 events");
        $widget.find(".graph-try-copy").click();
        assert.strictEqual(copied, JSON.stringify(second, null, 2) + "\n\n" + JSON.stringify(first, null, 2));
        for (var i = 0; i < 60; i++) {
            socket.receive({type: "next", id: "1", payload: first});
        }
        assert.strictEqual($code.find("> .graph-json-value").length, 50);
        assert.strictEqual($status.text(), "Listening \u00b7 50 events");
    });

    var $copy = $widget.find(".graph-try-copy");
    var $copyStatus = $widget.find(".graph-try-copy-status");
    var CopyFailed = "Copy failed. Expand all and select the response.";

    test("Copy reports success", function () {
        respond(Sample);
        $copy.click();
        assert.strictEqual($copyStatus.text(), "Copied");
    });

    test("Copy handles an unavailable clipboard", function () {
        respond(Sample);
        var write = w.navigator.clipboard.writeText;
        try {
            w.navigator.clipboard.writeText = undefined;
            $copy.click();
        } finally {
            w.navigator.clipboard.writeText = write;
        }
        assert.strictEqual($copyStatus.text(), CopyFailed);
    });

    test("Copy handles a rejected clipboard write", function () {
        respond(Sample);
        clipboardMode = "reject";
        try {
            $copy.click();
        } finally {
            clipboardMode = "ok";
        }
        assert.strictEqual($copyStatus.text(), CopyFailed);
    });

    test("a new response starts with fresh Copy feedback", function () {
        respond(Sample);
        $copy.click();
        assert.strictEqual($copyStatus.text(), "Copied");
        run("{ block_newest { height } }");
        pending[1]({status: 200, responseJSON: {data: {block_newest: {height: 2}}}});
        assert.strictEqual($copy.text(), "Copy");
        assert.strictEqual($copyStatus.text(), "");
    });

    test("a copy that settles after the result changed says nothing", function () {
        clipboardMode = "defer";
        try {
            respond(Sample);
            copies = [];
            $copy.click();
            run("{ block_newest { height } }");
            pending[1]({status: 200, responseJSON: {data: {block_newest: {height: 2}}}});
            copies[0].ok();
            assert.strictEqual($copyStatus.text(), "");
            $copy.click();
            $widget.find(".graph-try-reset").click();
            copies[1].fail();
            assert.strictEqual($copyStatus.text(), "");
            // A second copy supersedes the first.
            respond(Sample);
            copies = [];
            $copy.click();
            $copy.click();
            copies[0].fail();
            assert.strictEqual($copyStatus.text(), "");
            copies[1].ok();
            assert.strictEqual($copyStatus.text(), "Copied");
        } finally {
            clipboardMode = "ok";
        }
    });

    test("a subscription event clears Copy feedback", function () {
        reset();
        run("subscription { blocks { height } }");
        sockets[0].receive({type: "connection_ack"});
        sockets[0].receive({type: "next", id: "1", payload: {data: {blocks: {height: 1}}}});
        $copy.click();
        assert.strictEqual($copyStatus.text(), "Copied");
        sockets[0].receive({type: "next", id: "1", payload: {data: {blocks: {height: 2}}}});
        assert.strictEqual($copyStatus.text(), "");
    });

    test("bulk folding of a wide list pairs each toggle with its own node without searching siblings", function () {
        var wide = {data: {posts: []}};
        for (var i = 0; i < 1000; i++) {
            wide.data.posts.push({tx_hash: "h" + i, tx: {seen: i}});
        }
        respond(wide);
        var nextAll = $.fn.nextAll;
        var searches = 0;
        $.fn.nextAll = function () {
            searches++;
            return nextAll.apply(this, arguments);
        };
        try {
            $widget.find(".graph-try-collapse").click();
            // Every post and the tx inside it; response, data and posts stay open.
            assert.strictEqual($code.find(".graph-json-collapsed").length, 2000);
            $code.find(".graph-json-toggle").each(function () {
                var $node = $(this).data("node");
                var expanded = $(this).attr("aria-expanded") === "true";
                assert.strictEqual($node.hasClass("graph-json-collapsed"), !expanded);
                assert.strictEqual($(this).attr("data-depth") >= 3, !expanded);
            });
            $widget.find(".graph-try-expand").click();
            assert.strictEqual($code.find(".graph-json-collapsed").length, 0);
            assert.strictEqual($code.find("[aria-expanded='false']").length, 0);
            // One toggle still folds only its own node.
            var $one = $code.find("[aria-label='Toggle item 500']").click();
            assert.strictEqual($code.find(".graph-json-collapsed").length, 1);
            assert.ok(/"h500"/.test($one.data("node").text()));
            assert.strictEqual(searches, 0);
        } finally {
            $.fn.nextAll = nextAll;
        }
        assert.strictEqual($code.text(), JSON.stringify(wide, null, 2));
    });

    test("both editors mirror edits", function () {
        reset();
        $widget.find("textarea").each(function () {
            $(this).val("{}").trigger("input");
            assert.ok($(this).siblings("pre").find("code").text() === "{}\n", "stale editor text");
        });
    });

    test("the highlight tracks scrolling", function () {
        reset();
        $query.scrollTop(19).trigger("scroll");
        assert.ok($query.siblings("pre").find("code").css("transform").includes("-19px"), "stale scroll offset");
    });

    test("Ctrl and Cmd Enter run from either editor", function () {
        $widget.find("textarea").each(function () {
            var editor = $(this);
            ["ctrlKey", "metaKey"].forEach(function (modifier) {
                reset();
                $query.val("{ block_newest { height } }");
                var event = $.Event("keydown", {key: "Enter"});
                event[modifier] = true;
                editor.trigger(event);
                assert.strictEqual(pending.length, 1);
            });
        });
        // Enter alone is just a newline.
        reset();
        $query.trigger($.Event("keydown", {key: "Enter"}));
        assert.strictEqual(pending.length, 0);
    });

    var failed = 0;
    tests.forEach(function (t) {
        try {
            t.fn();
            console.log("ok   " + t.name);
        } catch (e) {
            failed++;
            console.log("FAIL " + t.name + "\n     " + e.message);
        }
    });
    w.close();
    process.exitCode = failed ? 1 : 0;
});
