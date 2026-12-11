from pathlib import Path
import sys
root = Path(__file__).resolve().parent
path = Path(sys.argv[1]) / "engines/nvidia/vidu-s3/src/api/vidu_generate.cpp"
original = path.read_text()
if "json rolling_live(" in original:
    raise RuntimeError("Rolling patch already installed")
def insert(text, anchor, new):
    if text.count(anchor) != 1:
        raise RuntimeError("Patch anchor mismatch: "+anchor)
    return text.replace(anchor,new)
source = insert(original, "#include <functional>", "#include <functional>\n#include <fstream>")
anchor = "int live_worker(Options args) {"
source = insert(source,anchor,(root/"loc-rolling.inc").read_text()+"\n\n"+anchor)
anchor = '''                cancelled_id = message["cancel"].get<int64_t>();
                continue;'''
source = insert(source,anchor,'''                cancelled_id = message["cancel"].get<int64_t>();
                input_ready.notify_one();
                continue;''')
anchor = '''            args.duration = request.at("duration").get<double>();
            args.seed = request.value("seed", int64_t(42));
            const auto id = request.value("id", int64_t(-1));
            const auto poll = [&] { if (id >= 0 && cancelled_id.load() == id) throw Cancelled{}; };'''
source = insert(source,anchor,'''            args.seed = request.value("seed", int64_t(42));
            const auto id = request.value("id", int64_t(-1));
            const auto poll = [&] { if (id >= 0 && cancelled_id.load() == id) throw Cancelled{}; };
            if (request.contains("pcm") || request.value("end", false)) continue;
            if (request.value("rolling", false)) {
                if (managed || upscaler || id < 0)
                    throw std::invalid_argument("Rolling trial requires GPU-resident weights, native pixels and an id");
                refining = true;
                const auto next = [&] {
                    std::unique_lock lock(input_mutex);
                    input_ready.wait(lock, [&] {
                        return input_closed || !lines.empty() || cancelled_id.load() == id;
                    });
                    poll();
                    if (lines.empty()) return json{{"end", true}};
                    const auto packet = json::parse(lines.front());
                    if (packet.value("id", int64_t(-1)) != id ||
                        (!packet.contains("pcm") && !packet.value("end", false)))
                        throw std::runtime_error("Unexpected input packet in rolling request");
                    lines.pop_front();
                    return packet;
                };
                const auto result = rolling_live(args, bundle, anchors, denoiser, refinement, dac, speech,
                                                 text[0], next, poll);
                trace(result);
                live_message(result);
                continue;
            }
            args.duration = request.at("duration").get<double>();''')
anchor = '''                vidu_refiner_reset(refinement.model.get());
                vidu_video_vae_reset(refinement.decoder.get());'''
source = insert(source,anchor,'''                vidu_backbone_reset(denoiser.get());
                vidu_refiner_reset(refinement.model.get());
                vidu_video_vae_reset(refinement.decoder.get());''')
path.write_text(source,newline="\n")