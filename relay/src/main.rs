use axum::{
    Router,
    extract::{Path, Request, State},
    http::{StatusCode, header},
    response::Response,
    routing::get,
};
use hyper_util::rt::TokioIo;
use moq_net::{Prefixes, origin};
use moq_tokio::websocket;

const PROTOCOL: &str = "qmux-01.moqt-18";

#[tokio::main]
async fn main() -> anyhow::Result<()> {
    let (origin, driver) = origin::Producer::new(Default::default());
    tokio::spawn(moq_net::clock::run(driver));
    let app = Router::new()
        .route("/rooms/{room}/{id}", get(upgrade))
        .with_state(origin);
    let listener = tokio::net::TcpListener::bind("127.0.0.1:3001").await?;
    axum::serve(listener, app).await?;
    Ok(())
}

async fn upgrade(
    State(origin): State<origin::Producer>,
    Path((room, id)): Path<(String, String)>,
    mut req: Request,
) -> Result<Response, StatusCode> {
    let h = req.headers();
    // Only the local lobby forwards authenticated upgrades. Reject direct browser requests.
    if h.contains_key(header::ORIGIN)
        || h.get(header::UPGRADE)
            .is_none_or(|v| !v.as_bytes().eq_ignore_ascii_case(b"websocket"))
        || !h
            .get_all(header::SEC_WEBSOCKET_PROTOCOL)
            .iter()
            .filter_map(|v| v.to_str().ok())
            .flat_map(|v| v.split(','))
            .any(|v| v.trim() == PROTOCOL)
        || [&room, &id].iter().any(|s| {
            s.is_empty()
                || !s
                    .bytes()
                    .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
        })
    {
        return Err(StatusCode::BAD_REQUEST);
    }
    let key = tungstenite::handshake::derive_accept_key(
        h.get(header::SEC_WEBSOCKET_KEY)
            .ok_or(StatusCode::BAD_REQUEST)?
            .as_bytes(),
    );
    let upgrade = hyper::upgrade::on(&mut req);
    tokio::spawn(async move {
        if let Err(e) = serve(upgrade, origin, room, id).await {
            eprintln!("media session: {e:#}");
        }
    });
    Ok(Response::builder()
        .status(101)
        .header(header::CONNECTION, "Upgrade")
        .header(header::UPGRADE, "websocket")
        .header(header::SEC_WEBSOCKET_ACCEPT, key)
        .header(header::SEC_WEBSOCKET_PROTOCOL, PROTOCOL)
        .body(Default::default())
        .unwrap())
}

async fn serve(
    upgrade: hyper::upgrade::OnUpgrade,
    origin: origin::Producer,
    room: String,
    id: String,
) -> anyhow::Result<()> {
    let mut allowed = Prefixes::new();
    allowed.insert(id.parse()?);
    let read = origin.scope(room.as_str(), &Prefixes::all())?;
    let write = origin.scope(room.as_str(), &allowed)?;
    let admission = kuic_sock::admission::Admission::default();
    let mut options = websocket::Options::new(
        "ws://localhost/".parse()?,
        moq_net::Server::new().with_versions(
            "moq-transport-18"
                .parse::<moq_net::Version>()
                .unwrap()
                .into(),
        ),
        admission.enter().unwrap(),
    );
    options.link.alpn = Some(PROTOCOL.into());
    let (setup, driver) = websocket::accept(TokioIo::new(upgrade.await?), options).await?;
    tokio::spawn(driver);
    let session = setup
        .read()
        .await?
        .with_publisher(read.consume())
        .with_subscriber(write)
        .ok()
        .await?;
    session.closed().await;
    Ok(())
}
