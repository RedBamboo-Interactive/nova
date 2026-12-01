using System.Net;
using System.Text;
using System.Text.Json.Nodes;
using Leaf.Sdk;
using Leaf.Sdk.Services;
using Xunit;

namespace Leaf.Plugins.Nova.Tests;

/// <summary>
/// The ambient poller runs only while Smart Home is installed and enabled, and backs a failing
/// source off. Time is simulated: nothing here sleeps.
/// </summary>
public sealed class LivePollerTests
{
    private const string Sonos = "http://localhost:5005/zones";
    private const string Spotify = "http://127.0.0.1:18804/api/apps/smart-home/spotify/playback";
    private const string Hue = "http://127.0.0.1:18804/api/apps/smart-home/hue/groups";

    [Fact]
    public void Not_installed_makes_no_request_for_ten_minutes()
    {
        using var run = new Harness(installed: null);

        run.Advance(600);

        Assert.Empty(run.Bridge.Requests);
        Assert.Empty(run.Posts);
    }

    [Theory]
    [InlineData("disabled")]
    [InlineData("tripped")]
    [InlineData("mismatch")]
    public void Installed_but_not_enabled_makes_no_request(string status)
    {
        using var run = new Harness(installed: status);

        run.Advance(600);

        Assert.Empty(run.Bridge.Requests);
    }

    [Fact]
    public void Healthy_sources_keep_their_cadence()
    {
        using var run = new Harness();

        run.Advance(600);

        Assert.Equal(Every(5, from: 10, to: 600), run.Bridge.Times(Sonos));
        Assert.Equal(Every(5, from: 10, to: 600), run.Bridge.Times(Spotify));
        Assert.Equal(Every(15, from: 10, to: 600), run.Bridge.Times(Hue));
        Assert.Empty(run.Posts);
    }

    [Fact]
    public void Changes_after_the_baseline_post_the_same_live_events()
    {
        using var run = new Harness();
        run.Advance(12);
        Assert.Empty(run.Posts);

        run.Bridge.Change();
        run.Advance(15);

        Assert.Equal(
            [
                ("hue", "Office lights turned off"),
                ("sonos", "Now playing in Kitchen: Second — Band"),
                ("spotify", "Now playing: Second — Band"),
            ],
            run.Posts.Order());
    }

    [Theory]
    [InlineData(Failure.ServerError)]
    [InlineData(Failure.BadRequest)]
    [InlineData(Failure.Unreachable)]
    [InlineData(Failure.TimedOut)]
    [InlineData(Failure.NotJson)]
    [InlineData(Failure.WrongShape)]
    public void Repeated_failures_lengthen_the_interval_up_to_five_minutes(Failure failure)
    {
        using var run = new Harness();
        run.Bridge.FailAll(failure);

        run.Advance(1250);

        int[] fiveSecondSource = [10, 15, 25, 45, 85, 165, 325, 625, 925, 1225];
        Assert.Equal(fiveSecondSource, run.Bridge.Times(Sonos));
        Assert.Equal(fiveSecondSource, run.Bridge.Times(Spotify));
        Assert.Equal([10, 25, 55, 115, 235, 475, 775, 1075], run.Bridge.Times(Hue));
    }

    [Fact]
    public void A_failing_source_does_not_slow_the_others()
    {
        using var run = new Harness();
        run.Bridge.Fail(Hue, Failure.TimedOut);

        run.Advance(600);

        Assert.Equal(Every(5, from: 10, to: 600), run.Bridge.Times(Sonos));
        Assert.Equal(Every(5, from: 10, to: 600), run.Bridge.Times(Spotify));
        Assert.Equal([10, 25, 55, 115, 235, 475], run.Bridge.Times(Hue));
    }

    [Theory]
    [InlineData(Sonos, 5, "sonos")]
    [InlineData(Spotify, 5, "spotify")]
    [InlineData(Hue, 15, "hue")]
    public void The_first_success_restores_the_interval_and_is_a_silent_baseline(string url, int interval, string source)
    {
        using var run = new Harness();
        run.Advance(12);
        run.Bridge.Fail(url, Failure.ServerError);
        run.Advance(600);
        var next = run.Bridge.Times(url)[^1] + 300;
        run.Bridge.Recover(url);
        run.Bridge.Change();
        run.Posts.Clear();
        run.Bridge.Requests.Clear();

        run.Advance(next + 3 * interval - run.Now);

        Assert.Equal([next, next + interval, next + 2 * interval, next + 3 * interval], run.Bridge.Times(url));
        Assert.DoesNotContain(run.Posts, post => post.Source == source);

        run.Bridge.Change();
        run.Advance(interval);

        Assert.Single(run.Posts, post => post.Source == source);
    }

    [Fact]
    public void A_single_failure_also_re_baselines()
    {
        using var run = new Harness();
        run.Advance(12);
        run.Bridge.Fail(Spotify, Failure.ServerError);
        run.Advance(5); // fails at t=15
        run.Bridge.Recover(Spotify);
        run.Bridge.Change();

        run.Advance(5);

        Assert.Equal([10, 15, 20], run.Bridge.Times(Spotify));
        Assert.DoesNotContain(run.Posts, post => post.Source == "spotify");
    }

    [Fact]
    public void A_failed_post_is_not_a_source_failure()
    {
        using var run = new Harness();
        run.Advance(12);
        run.PostFails = true;
        run.Bridge.Change();

        run.Advance(48);

        Assert.Equal(Every(5, from: 10, to: 60), run.Bridge.Times(Spotify));
    }

    [Theory]
    [InlineData(Spotify)]
    [InlineData(Hue)]
    public void A_kernel_404_stops_every_source_until_the_next_check(string url)
    {
        using var run = new Harness();
        run.Bridge.Fail(url, Failure.NotFound);

        run.Advance(69);

        Assert.Equal([10], run.Bridge.Times(url));
        Assert.All(run.Bridge.Requests, request => Assert.Equal(10, request.At));

        // Still listed as enabled, so each later check tries once and stops again.
        run.Advance(600 - run.Now);
        Assert.Equal(Every(60, from: 10, to: 600), run.Bridge.Times(url));
        Assert.True(run.Bridge.Requests.Count <= 3 * run.Bridge.Times(url).Length);
    }

    [Fact]
    public void A_sonos_404_is_an_ordinary_failure()
    {
        using var run = new Harness();
        run.Bridge.Fail(Sonos, Failure.NotFound);

        run.Advance(100);

        Assert.Equal([10, 15, 25, 45, 85], run.Bridge.Times(Sonos));
        Assert.Equal(Every(5, from: 10, to: 100), run.Bridge.Times(Spotify));
    }

    [Fact]
    public void Installing_later_starts_polling_within_a_minute()
    {
        using var run = new Harness(installed: null);
        run.Advance(300);

        run.Entities.Install("enabled");
        run.Advance(60);

        Assert.Equal(310, run.Bridge.Times(Sonos)[0]);
        Assert.Equal(310, run.Bridge.Times(Spotify)[0]);
        Assert.Equal(310, run.Bridge.Times(Hue)[0]);
        Assert.Empty(run.Posts);
    }

    [Theory]
    [InlineData(null)]
    [InlineData("disabled")]
    public void Removing_it_stops_polling_and_its_return_starts_from_a_new_baseline(string? after)
    {
        using var run = new Harness();
        run.Advance(100);

        run.Entities.Install(after);
        run.Advance(60);
        run.Bridge.Requests.Clear();
        run.Advance(600);

        Assert.Empty(run.Bridge.Requests);

        run.Bridge.Change();
        run.Entities.Install("enabled");
        run.Advance(70);

        Assert.NotEmpty(run.Bridge.Requests);
        Assert.Empty(run.Posts);
    }

    [Fact]
    public void An_unreadable_installation_state_keeps_the_last_answer()
    {
        using var run = new Harness();
        run.Entities.Broken = true;
        run.Advance(100);
        Assert.Empty(run.Bridge.Requests);

        run.Entities.Broken = false;
        run.Advance(100);
        run.Entities.Broken = true;
        run.Bridge.Requests.Clear();
        run.Advance(300);

        Assert.Equal(60, run.Bridge.Times(Spotify).Length);
    }

    [Fact]
    public void Shutdown_ends_the_run()
    {
        var run = new Harness();
        run.Advance(100);

        run.Dispose();

        Assert.True(run.Run.IsCompleted);
        Assert.False(run.Run.IsFaulted);
    }

    private static int[] Every(int seconds, int from, int to)
        => Enumerable.Range(0, (to - from) / seconds + 1).Select(i => from + i * seconds).ToArray();

    public enum Failure { ServerError, BadRequest, NotFound, Unreachable, TimedOut, NotJson, WrongShape }

    /// <summary>The poller on a manual clock, with every continuation run on the test thread.</summary>
    private sealed class Harness : IDisposable
    {
        private readonly Pump _pump = new();
        private readonly ManualClock _clock = new();
        private readonly CancellationTokenSource _stop = new();

        public Harness(string? installed = "enabled")
        {
            Entities.Install(installed);
            Bridge = new FakeBridge(() => Now);
            var poller = new LivePoller((source, content, _) =>
            {
                if (PostFails) throw new InvalidOperationException("LIVE unavailable");
                Posts.Add((source, content));
                return Task.CompletedTask;
            }, Entities, Bridge, _clock);
            Task? run = null;
            _pump.Do(() => run = poller.RunAsync(_stop.Token));
            Run = run!;
        }

        public Task Run { get; }
        public FakeEntities Entities { get; } = new();
        public FakeBridge Bridge { get; }
        public List<(string Source, string Content)> Posts { get; } = [];
        public bool PostFails { get; set; }

        /// <summary>Whole seconds since the poller started.</summary>
        public int Now => (int)(_clock.GetUtcNow() - ManualClock.Start).TotalSeconds;

        public void Advance(int seconds)
        {
            var target = _clock.GetUtcNow() + TimeSpan.FromSeconds(seconds);
            while (_clock.NextDue() is { } due && due <= target)
                _pump.Do(_clock.FireNext);
            _clock.MoveTo(target);
            Assert.False(Run.IsCompleted, Run.Exception?.ToString());
        }

        public void Dispose()
        {
            if (!_stop.IsCancellationRequested) _pump.Do(_stop.Cancel);
        }
    }

    private sealed class Pump : SynchronizationContext
    {
        private readonly Queue<(SendOrPostCallback Callback, object? State)> _queue = new();

        public override void Post(SendOrPostCallback d, object? state)
        {
            lock (_queue) _queue.Enqueue((d, state));
        }

        public void Do(Action action)
        {
            var previous = Current;
            SetSynchronizationContext(this);
            try
            {
                action();
                while (true)
                {
                    (SendOrPostCallback Callback, object? State) next;
                    lock (_queue)
                        if (!_queue.TryDequeue(out next)) return;
                    next.Callback(next.State);
                }
            }
            finally { SetSynchronizationContext(previous); }
        }
    }

    private sealed class ManualClock : TimeProvider
    {
        public static readonly DateTimeOffset Start = new(2026, 12, 1, 12, 0, 0, TimeSpan.Zero);
        private readonly List<ManualTimer> _timers = [];
        private DateTimeOffset _now = Start;

        public override DateTimeOffset GetUtcNow() => _now;

        public DateTimeOffset? NextDue() => _timers.Count == 0 ? null : _timers.Min(t => t.Due);

        public void FireNext()
        {
            var timer = _timers.MinBy(t => t.Due)!;
            _timers.Remove(timer);
            _now = timer.Due;
            timer.Fire();
        }

        public void MoveTo(DateTimeOffset now) => _now = now;

        public override ITimer CreateTimer(TimerCallback callback, object? state, TimeSpan dueTime, TimeSpan period)
        {
            var timer = new ManualTimer(this, () => callback(state));
            timer.Change(dueTime, period);
            return timer;
        }

        private sealed class ManualTimer(ManualClock clock, Action fire) : ITimer
        {
            public DateTimeOffset Due { get; private set; }
            public Action Fire { get; } = fire;

            public bool Change(TimeSpan dueTime, TimeSpan period)
            {
                clock._timers.Remove(this);
                if (dueTime == Timeout.InfiniteTimeSpan) return true;
                Due = clock._now + dueTime;
                clock._timers.Add(this);
                return true;
            }

            public void Dispose() => clock._timers.Remove(this);
            public ValueTask DisposeAsync() { Dispose(); return ValueTask.CompletedTask; }
        }
    }

    /// <summary>Stands in for both Smart Home routes and the Sonos bridge.</summary>
    private sealed class FakeBridge(Func<int> now) : HttpMessageHandler
    {
        private readonly Dictionary<string, Failure> _failures = [];
        private bool _changed;

        public List<(int At, string Url)> Requests { get; } = [];

        public int[] Times(string url) => Requests.Where(r => r.Url == url).Select(r => r.At).ToArray();
        public void Fail(string url, Failure failure) => _failures[url] = failure;
        public void FailAll(Failure failure)
        {
            foreach (var url in new[] { Sonos, Spotify, Hue }) Fail(url, failure);
        }
        public void Recover(string url) => _failures.Remove(url);

        /// <summary>Another track on both players, and the light toggled.</summary>
        public void Change() => _changed = !_changed;

        protected override Task<HttpResponseMessage> SendAsync(HttpRequestMessage request, CancellationToken ct)
        {
            var url = request.RequestUri!.ToString();
            Requests.Add((now(), url));
            if (!_failures.TryGetValue(url, out var failure)) return Respond(HttpStatusCode.OK, Body(url));
            return failure switch
            {
                Failure.ServerError => Respond(HttpStatusCode.InternalServerError, "{}"),
                Failure.BadRequest => Respond(HttpStatusCode.BadRequest, """{"error":"not configured"}"""),
                Failure.NotFound => Respond(HttpStatusCode.NotFound, "{}"),
                Failure.Unreachable => Task.FromException<HttpResponseMessage>(new HttpRequestException("refused")),
                Failure.TimedOut => Task.FromException<HttpResponseMessage>(new TaskCanceledException("timed out")),
                Failure.NotJson => Respond(HttpStatusCode.OK, "<html>"),
                _ => Respond(HttpStatusCode.OK, "\"unexpected\""),
            };
        }

        private static Task<HttpResponseMessage> Respond(HttpStatusCode status, string body)
            => Task.FromResult(new HttpResponseMessage(status)
            {
                Content = new StringContent(body, Encoding.UTF8, "application/json"),
            });

        private string Body(string url)
        {
            var track = _changed ? "Second" : "First";
            var on = _changed ? "false" : "true";
            var body = url switch
            {
                Sonos => """[{"coordinator":{"roomName":"Kitchen","state":{"playbackState":"PLAYING","currentTrack":{"title":"TRACK","artist":"Band"}}}}]""",
                Spotify => """{"playing":true,"track_uri":"uri:TRACK","track":"TRACK","artist":"Band"}""",
                Hue => """{"1":{"name":"Office","type":"Room","action":{"on":LIGHT,"bri":100}}}""",
                _ => throw new InvalidOperationException($"Unexpected request: {url}"),
            };
            return body.Replace("TRACK", track).Replace("LIGHT", on);
        }
    }

    /// <summary>The kernel's plugin and plugin-status entities.</summary>
    private sealed class FakeEntities : IEntityStore
    {
        private readonly Dictionary<string, LeafEntity> _statuses = new[] { "enabled", "disabled", "tripped", "mismatch" }
            .ToDictionary(slug => slug, slug => Entity("plugin-status", slug, new JsonObject()));
        private LeafEntity? _smartHome;

        public bool Broken { get; set; }

        /// <summary>Smart Home with this status slug, or not installed when null.</summary>
        public void Install(string? status) => _smartHome = status is null ? null
            : Entity("plugin", "smart-home", new JsonObject { ["status"] = _statuses[status].Id.ToString() });

        private static LeafEntity Entity(string type, string slug, JsonObject data)
            => new(Guid.NewGuid(), type, slug, slug, data, DateTimeOffset.UnixEpoch, DateTimeOffset.UnixEpoch, "system");

        public Task<LeafEntity?> GetBySlugAsync(string typeSlug, string slug, CancellationToken ct = default)
        {
            if (Broken) throw new InvalidOperationException("database unavailable");
            return Task.FromResult(typeSlug switch
            {
                "plugin" when slug == "smart-home" => _smartHome,
                "plugin-status" => _statuses.GetValueOrDefault(slug),
                _ => null,
            });
        }

        public Task<LeafEntity?> GetAsync(Guid id, CancellationToken ct = default) => throw new NotSupportedException();
        public Task<LeafEntity?> GetBySlugAsync(string slug, CancellationToken ct = default) => throw new NotSupportedException();
        public Task<IReadOnlyList<LeafEntity>> QueryAsync(EntityQuery query, CancellationToken ct = default) => throw new NotSupportedException();
        public Task<LeafEntity> CreateAsync(string typeSlug, string name, JsonObject? data = null, CancellationToken ct = default) => throw new NotSupportedException();
        public Task<LeafEntity> UpsertBySlugAsync(string typeSlug, string slug, string name, JsonObject? data = null, CancellationToken ct = default) => throw new NotSupportedException();
        public Task<LeafEntity> PatchAsync(Guid id, JsonObject dataPatch, string? name = null, CancellationToken ct = default) => throw new NotSupportedException();
        public Task<LeafEntity> ReplaceDataAsync(Guid id, JsonObject data, string? name = null, CancellationToken ct = default) => throw new NotSupportedException();
        public Task DeleteAsync(Guid id, CancellationToken ct = default) => throw new NotSupportedException();
    }
}
