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
